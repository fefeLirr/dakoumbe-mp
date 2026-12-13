import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const ADMIN_KEY = "dakoumbe2026";

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...CORS }
  });
}

async function hashPin(pin) {
  const data = new TextEncoder().encode("dk_pin_v1:" + String(pin));
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanName(raw) {
  return String(raw || "").trim().replace(/[<>]/g, "").slice(0, 16);
}

function generateUniquePin(accounts) {
  const used = new Set(Object.values(accounts || {}).map((a) => a && a.pin).filter(Boolean));
  for (let i = 0; i < 50; i++) {
    const pin = String(100000 + Math.floor(Math.random() * 900000));
    if (!used.has(pin)) return pin;
  }
  return String(Date.now()).slice(-6);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (url.pathname === "/match") {
      const id = env.ROOMS.idFromName("__MATCHMAKER__");
      return env.ROOMS.get(id).fetch(request);
    }

    if (
      url.pathname === "/leaderboard" ||
      url.pathname === "/account/register" ||
      url.pathname === "/account/login" ||
      url.pathname === "/account/rename" ||
      url.pathname === "/admin/clean-joueurs" ||
      url.pathname === "/admin/delete-account"
    ) {
      const id = env.ROOMS.idFromName("__DUEL_LOBBY__");
      return env.ROOMS.get(id).fetch(request);
    }

    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("Serveur multijoueur Dakoumbé opérationnel.", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", ...CORS }
      });
    }

    const roomCode = (url.searchParams.get("room") || "DEFAULT")
      .trim()
      .toUpperCase()
      .slice(0, 16);

    const id = env.ROOMS.idFromName(roomCode);
    return env.ROOMS.get(id).fetch(request);
  }
};

function calcScore(p) {
  return (p.marbles || 0) * 10 + (p.rareVal || 0) * 2;
}

export class RoomDO extends DurableObject {
  getPendingDuels() {
    const now = Date.now();
    this.pendingDuels = (this.pendingDuels || []).filter((d) => d && d.expiresAt > now);
    return this.pendingDuels;
  }

  async getMissedDuelsList() {
    if (!this.missedDuelsCache) {
      this.missedDuelsCache = (await this.ctx.storage.get("missedDuels")) || [];
    }
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    this.missedDuelsCache = this.missedDuelsCache.filter((d) => d && (d.createdAt || d.expiresAt || 0) > cutoff);
    return this.missedDuelsCache;
  }

  async deliverPendingDuels(ws, uid, name) {
    const now = Date.now();
    const duels = this.getPendingDuels();
    const nm = String(name || "").trim().toLowerCase();
    const activeRooms = new Set();
    for (const d of duels) {
      if (d.sender === uid) continue;
      const matchUid = d.toUid && uid && d.toUid === uid;
      const matchName = d.toName && nm && String(d.toName).trim().toLowerCase() === nm;
      if (matchUid || matchName) {
        activeRooms.add(d.room);
        try {
          ws.send(JSON.stringify(d));
        } catch {}
      }
    }
    const missedAll = await this.getMissedDuelsList();
    const myMissed = missedAll.filter((d) => {
      if (!d || d.sender === uid) return false;
      if (d.expiresAt && d.expiresAt > now) return false;
      if (activeRooms.has(d.room)) return false;
      const matchUid = d.toUid && uid && d.toUid === uid;
      const matchName = d.toName && nm && String(d.toName).trim().toLowerCase() === nm;
      return matchUid || matchName;
    });
    try {
      ws.send(JSON.stringify({ type: "missed_duels", list: myMissed, sender: "server" }));
    } catch {}
  }
  async getLbMap() {
    if (!this.lbCache) {
      this.lbCache = (await this.ctx.storage.get("lb")) || {};
    }
    return this.lbCache;
  }

  async getAccountsMap() {
    if (!this.accCache) {
      this.accCache = (await this.ctx.storage.get("accounts")) || {};
    }
    return this.accCache;
  }

  async buildSortedLb() {
    const map = await this.getLbMap();
    const onlineSet = new Set();
    for (const sock of this.ctx.getWebSockets()) {
      const m = sock.deserializeAttachment();
      if (m && m.uid) onlineSet.add(m.uid);
    }
    return Object.values(map)
      .map((p) => ({ ...p, online: onlineSet.has(p.uid) }))
      .sort((a, b) => calcScore(b) - calcScore(a))
      .slice(0, 100);
  }

  async broadcastLb() {
    const list = await this.buildSortedLb();
    const payload = JSON.stringify({ type: "lb_update", list, sender: "server" });
    for (const sock of this.ctx.getWebSockets()) {
      try {
        sock.send(payload);
      } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/leaderboard") {
      const list = await this.buildSortedLb();
      return jsonResp({ list });
    }

    if (url.pathname === "/admin/clean-joueurs") {
      if (url.searchParams.get("key") !== ADMIN_KEY) {
        return jsonResp({ ok: false, error: "Clé invalide" }, 403);
      }
      const map = await this.getLbMap();
      let removed = 0;
      for (const [uid, entry] of Object.entries(map)) {
        const nm = String(entry?.name || "").trim().toLowerCase();
        if (!nm || nm === "joueur" || /^joueur-\d{4}$/.test(nm)) {
          delete map[uid];
          removed++;
        }
      }
      await this.ctx.storage.put("lb", map);
      await this.broadcastLb();
      return jsonResp({ ok: true, removed, remaining: Object.keys(map).length });
    }

    if (url.pathname === "/admin/delete-account") {
      if (url.searchParams.get("key") !== ADMIN_KEY) {
        return jsonResp({ ok: false, error: "Clé invalide" }, 403);
      }
      const target = String(url.searchParams.get("name") || "").trim().toLowerCase();
      if (!target) {
        return jsonResp({ ok: false, error: "Paramètre name manquant" }, 400);
      }
      const accounts = await this.getAccountsMap();
      let removedAcc = 0;
      const uidsToRemove = new Set();
      for (const [k, acc] of Object.entries(accounts)) {
        if (k === target || String(acc?.name || "").trim().toLowerCase() === target) {
          if (acc?.uid) uidsToRemove.add(acc.uid);
          delete accounts[k];
          removedAcc++;
        }
      }
      if (removedAcc > 0) {
        await this.ctx.storage.put("accounts", accounts);
      }
      const map = await this.getLbMap();
      let removedLb = 0;
      for (const [uid, entry] of Object.entries(map)) {
        const nm = String(entry?.name || "").trim().toLowerCase();
        if (nm === target || uidsToRemove.has(uid)) {
          delete map[uid];
          removedLb++;
        }
      }
      if (removedLb > 0) {
        await this.ctx.storage.put("lb", map);
        await this.broadcastLb();
      }
      return jsonResp({ ok: true, name: target, removedAcc, removedLb });
    }

    if (url.pathname === "/account/register" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonResp({ ok: false, error: "JSON invalide" }, 400); }
      const name = cleanName(body.name);
      if (name.length < 2 || name.toLowerCase() === "joueur" || /^joueur-\d{4}$/i.test(name)) {
        return jsonResp({ ok: false, error: "Choisissez un pseudo personnel (2 à 16 caractères)." }, 400);
      }

      const key = name.toLowerCase();
      const accounts = await this.getAccountsMap();
      const lb = await this.getLbMap();
      const reqUid = String(body.uid || crypto.randomUUID()).slice(0, 64);

      if (accounts[key] && accounts[key].uid !== reqUid) {
        return jsonResp({ ok: false, error: `Le pseudo « ${name} » est déjà pris.` }, 409);
      }
      const lbConflict = Object.values(lb).some(
        (p) => p.uid !== reqUid && cleanName(p.name).toLowerCase() === key
      );
      if (lbConflict) {
        return jsonResp({ ok: false, error: `Le pseudo « ${name} » est déjà utilisé.` }, 409);
      }

      const pin = (accounts[key] && accounts[key].pin) || generateUniquePin(accounts);
      const pinHash = await hashPin(pin);
      const marbles = Math.max(0, Math.min(1000000, parseInt(body.marbles, 10) || 30));
      const coins = Math.max(0, Math.min(10000000, parseInt(body.coins, 10) || 200));
      const rareOwn = body.rareOwn && typeof body.rareOwn === "object" ? body.rareOwn : {};
      const rareCount = Math.max(0, Math.min(100000, parseInt(body.rareCount, 10) || 0));
      const rareVal = Math.max(0, Math.min(10000000, parseInt(body.rareVal, 10) || 0));
      const w = Math.max(0, Math.min(100000, parseInt(body.w, 10) || 0));

      const acc = { uid: reqUid, name, pin, pinHash, marbles, coins, rareOwn, rareCount, rareVal, w, updatedAt: Date.now() };
      accounts[key] = acc;
      lb[reqUid] = { uid: reqUid, name, marbles, rareCount, rareVal, rareOwn, w, updatedAt: Date.now() };

      await this.ctx.storage.put("accounts", accounts);
      await this.ctx.storage.put("lb", lb);
      await this.broadcastLb();

      const { pinHash: _ignored, ...safeProfile } = acc;
      return jsonResp({ ok: true, profile: safeProfile });
    }

    if (url.pathname === "/account/login" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonResp({ ok: false, error: "JSON invalide" }, 400); }
      const name = cleanName(body.name);
      const key = name.toLowerCase();
      const accounts = await this.getAccountsMap();
      let acc = accounts[key];
      if (!acc) {
        // Fallback : retrouve aussi un joueur déjà présent dans le classement
        const lb = await this.getLbMap();
        const lbEntry = Object.values(lb).find((p) => cleanName(p.name).toLowerCase() === key);
        if (!lbEntry) {
          return jsonResp({ ok: false, error: `Aucun compte trouvé pour « ${name} ».` }, 404);
        }
        const pin = generateUniquePin(accounts);
        const pinHash = await hashPin(pin);
        acc = {
          uid: lbEntry.uid,
          name: lbEntry.name,
          pin,
          pinHash,
          marbles: lbEntry.marbles || 30,
          coins: 200,
          rareOwn: {},
          rareCount: lbEntry.rareCount || 0,
          rareVal: lbEntry.rareVal || 0,
          w: lbEntry.w || 0,
          updatedAt: Date.now()
        };
        accounts[key] = acc;
        await this.ctx.storage.put("accounts", accounts);
      } else if (!acc.pin) {
        acc.pin = generateUniquePin(accounts);
        acc.pinHash = await hashPin(acc.pin);
        await this.ctx.storage.put("accounts", accounts);
      }
      const { pinHash: _ignored, ...safeProfile } = acc;
      return jsonResp({ ok: true, profile: safeProfile });
    }

    if (url.pathname === "/account/rename" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonResp({ ok: false, error: "JSON invalide" }, 400); }
      const uid = String(body.uid || "").slice(0, 64);
      const newName = cleanName(body.newName);
      if (!uid || newName.length < 2 || newName.toLowerCase() === "joueur" || /^joueur-\d{4}$/i.test(newName)) {
        return jsonResp({ ok: false, error: "Pseudo invalide." }, 400);
      }
      const newKey = newName.toLowerCase();
      const accounts = await this.getAccountsMap();
      const lb = await this.getLbMap();

      if (accounts[newKey] && accounts[newKey].uid !== uid) {
        return jsonResp({ ok: false, error: `Le pseudo « ${newName} » existe déjà.` }, 409);
      }
      if (Object.values(lb).some((p) => p.uid !== uid && cleanName(p.name).toLowerCase() === newKey)) {
        return jsonResp({ ok: false, error: `Le pseudo « ${newName} » existe déjà.` }, 409);
      }

      const oldKey = Object.keys(accounts).find((k) => accounts[k].uid === uid);
      if (oldKey && oldKey !== newKey) {
        accounts[newKey] = { ...accounts[oldKey], name: newName, updatedAt: Date.now() };
        delete accounts[oldKey];
        await this.ctx.storage.put("accounts", accounts);
      } else if (oldKey) {
        accounts[oldKey].name = newName;
        await this.ctx.storage.put("accounts", accounts);
      }
      if (lb[uid]) {
        lb[uid].name = newName;
        lb[uid].updatedAt = Date.now();
        await this.ctx.storage.put("lb", lb);
      }
      await this.broadcastLb();
      return jsonResp({ ok: true, name: newName });
    }

    if (url.pathname === "/match") {
      const now = Date.now();
      const uid = url.searchParams.get("uid") || "";

      if (
        this.openRoom &&
        now - this.openRoom.updatedAt < 90000 &&
        this.openRoom.players.length < 4 &&
        !this.openRoom.players.includes(uid)
      ) {
        this.openRoom.players.push(uid);
        this.openRoom.updatedAt = now;
        const code = this.openRoom.code;
        if (this.openRoom.players.length >= 4) this.openRoom = null;
        return jsonResp({ room: code, isHost: false });
      }

      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      let code = "DK-";
      for (let i = 0; i < 4; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
      }
      this.openRoom = { code, players: [uid], updatedAt: now };

      return jsonResp({ room: code, isHost: true });
    }

    const uid = (url.searchParams.get("uid") || crypto.randomUUID()).slice(0, 64);
    const roomCode = (url.searchParams.get("room") || "").trim().toUpperCase();
    const isLobby = roomCode === "__DUEL_LOBBY__";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ uid, isLobby });
    if (isLobby) {
      await this.deliverPendingDuels(server, uid, "");
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let data;
    try {
      const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
      data = JSON.parse(raw);
    } catch {
      return;
    }

    const meta = ws.deserializeAttachment() || {};
    const sender = data.sender || meta.uid;

    if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t: data.t, sender: "server" }));
      return;
    }

    if (meta.isLobby && data.type === "profile_sync") {
      const name = cleanName(data.name) || "Joueur";
      const marbles = Math.max(0, Math.min(1000000, parseInt(data.marbles, 10) || 0));
      const rareCount = Math.max(0, Math.min(100000, parseInt(data.rareCount, 10) || 0));
      const rareVal = Math.max(0, Math.min(10000000, parseInt(data.rareVal, 10) || 0));
      const w = Math.max(0, Math.min(100000, parseInt(data.w, 10) || 0));

      const rareOwn = data.rareOwn && typeof data.rareOwn === "object" ? data.rareOwn : undefined;
      const map = await this.getLbMap();
      map[sender] = {
        uid: sender,
        name,
        marbles,
        rareCount,
        rareVal,
        rareOwn: rareOwn || (map[sender] && map[sender].rareOwn) || {},
        w,
        updatedAt: Date.now()
      };
      await this.ctx.storage.put("lb", map);

      // Met aussi à jour le compte enregistré (pour restauration multi-appareils)
      const accounts = await this.getAccountsMap();
      const accKey = Object.keys(accounts).find((k) => accounts[k].uid === sender);
      if (accKey) {
        accounts[accKey].marbles = marbles;
        accounts[accKey].rareCount = rareCount;
        accounts[accKey].rareVal = rareVal;
        accounts[accKey].w = w;
        if (typeof data.coins === "number") accounts[accKey].coins = Math.max(0, Math.min(10000000, parseInt(data.coins, 10) || 0));
        if (data.rareOwn && typeof data.rareOwn === "object") accounts[accKey].rareOwn = data.rareOwn;
        accounts[accKey].updatedAt = Date.now();
        await this.ctx.storage.put("accounts", accounts);
      }

      await this.broadcastLb();
      await this.deliverPendingDuels(ws, sender, name);
      return;
    }

    if (meta.isLobby && data.type === "lb_get") {
      const list = await this.buildSortedLb();
      try {
        ws.send(JSON.stringify({ type: "lb_update", list, sender: "server" }));
      } catch {}
      return;
    }

    if (meta.isLobby) {
      if (data.type === "duel_invite") {
        const now = Date.now();
        const duels = this.getPendingDuels();
        const item = { ...data, sender, createdAt: now, expiresAt: data.expiresAt || (now + 60000) };
        this.pendingDuels = duels.filter((d) => d.room !== item.room);
        this.pendingDuels.push(item);
        const missed = await this.getMissedDuelsList();
        this.missedDuelsCache = missed.filter((d) => d.room !== item.room);
        this.missedDuelsCache.push(item);
        if (this.missedDuelsCache.length > 200) {
          this.missedDuelsCache = this.missedDuelsCache.slice(-200);
        }
        await this.ctx.storage.put("missedDuels", this.missedDuelsCache);
      } else if (data.type === "duel_cancel" || data.type === "duel_accept" || data.type === "duel_refuse") {
        const duels = this.getPendingDuels();
        this.pendingDuels = duels.filter((d) => !(data.room && d.room === data.room));
        if (data.room) {
          const missed = await this.getMissedDuelsList();
          const next = missed.filter((d) => d.room !== data.room);
          if (next.length !== missed.length) {
            this.missedDuelsCache = next;
            await this.ctx.storage.put("missedDuels", next);
          }
        }
      } else if (data.type === "clear_missed_duels") {
        const nm = String(data.name || "").trim().toLowerCase();
        const targetRoom = data.room || "";
        const missed = await this.getMissedDuelsList();
        const next = missed.filter((d) => {
          if (!d) return false;
          const matchUid = d.toUid && sender && d.toUid === sender;
          const matchName = d.toName && nm && String(d.toName).trim().toLowerCase() === nm;
          if (!(matchUid || matchName)) return true;
          if (targetRoom) return d.room !== targetRoom;
          return false;
        });
        this.missedDuelsCache = next;
        await this.ctx.storage.put("missedDuels", next);
        return;
      }
    }

    const payload = JSON.stringify({ ...data, sender });
    for (const sock of this.ctx.getWebSockets()) {
      if (sock !== ws) {
        try {
          sock.send(payload);
        } catch {}
      }
    }
  }

  async webSocketClose(ws) {
    await this.notifyLeave(ws);
  }

  async webSocketError(ws) {
    await this.notifyLeave(ws);
  }

  async notifyLeave(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (!meta.uid) return;
    if (meta.isLobby) {
      await this.broadcastLb();
      return;
    }
    const payload = JSON.stringify({ type: "leave", sender: meta.uid });
    for (const sock of this.ctx.getWebSockets()) {
      if (sock !== ws) {
        try {
          sock.send(payload);
        } catch {}
      }
    }
  }
}
