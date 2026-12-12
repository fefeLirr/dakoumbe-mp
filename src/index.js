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

    // Matchmaking automatique : attribue un salon public existant ou en crée un
    if (url.pathname === "/match") {
      const id = env.ROOMS.idFromName("__MATCHMAKER__");
      return env.ROOMS.get(id).fetch(request);
    }

    // Page de test classique
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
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

export class RoomDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);

    // Logique du Matchmaker (instance __MATCHMAKER__)
    if (url.pathname === "/match") {
      const now = Date.now();
      const uid = url.searchParams.get("uid") || "";

      // Si un salon public attend des joueurs (moins de 90s et moins de 4 joueurs)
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

      // Sinon, créer un nouveau salon public
      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      let code = "DK-";
      for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
      this.openRoom = { code, players: [uid], updatedAt: now };

      return new Response(JSON.stringify({ room: code, isHost: true }), {
        headers: { "content-type": "application/json", ...CORS }
      });
    }

    // Logique WebSocket d'un salon de jeu
    const uid = (url.searchParams.get("uid") || crypto.randomUUID()).slice(0, 64);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ uid });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let data;
    try {
      data = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }

    const meta = ws.deserializeAttachment() || {};
    const sender = data.sender || meta.uid;

    if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t: data.t, sender: "server" }));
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
    this.notifyLeave(ws);
  }

  async webSocketError(ws) {
    this.notifyLeave(ws);
  }

  notifyLeave(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (!meta.uid) return;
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
