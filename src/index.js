import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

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

    if (url.pathname === "/leaderboard") {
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
  async getLbMap() {
    if (!this.lbCache) {
      this.lbCache = (await this.ctx.storage.get("lb")) || {};
    }
    return this.lbCache;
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
      return new Response(JSON.stringify({ list }), {
        headers: { "content-type": "application/json", ...CORS }
      });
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
        return new Response(JSON.stringify({ room: code, isHost: false }), {
          headers: { "content-type": "application/json", ...CORS }
        });
      }

      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      let code = "DK-";
      for (let i = 0; i < 4; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
      }
      this.openRoom = { code, players: [uid], updatedAt: now };

      return new Response(JSON.stringify({ room: code, isHost: true }), {
        headers: { "content-type": "application/json", ...CORS }
      });
    }

    const uid = (url.searchParams.get("uid") || crypto.randomUUID()).slice(0, 64);
    const roomCode = (url.searchParams.get("room") || "").trim().toUpperCase();
    const isLobby = roomCode === "__DUEL_LOBBY__";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ uid, isLobby });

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
      const name = String(data.name || "Joueur").trim().replace(/[<>]/g, "").slice(0, 24) || "Joueur";
      const marbles = Math.max(0, Math.min(1000000, parseInt(data.marbles, 10) || 0));
      const rareCount = Math.max(0, Math.min(100000, parseInt(data.rareCount, 10) || 0));
      const rareVal = Math.max(0, Math.min(10000000, parseInt(data.rareVal, 10) || 0));
      const w = Math.max(0, Math.min(100000, parseInt(data.w, 10) || 0));

      const map = await this.getLbMap();
      map[sender] = {
        uid: sender,
        name,
        marbles,
        rareCount,
        rareVal,
        w,
        updatedAt: Date.now()
      };
      await this.ctx.storage.put("lb", map);
      await this.broadcastLb();
      return;
    }

    if (meta.isLobby && data.type === "lb_get") {
      const list = await this.buildSortedLb();
      try {
        ws.send(JSON.stringify({ type: "lb_update", list, sender: "server" }));
      } catch {}
      return;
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
