import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Endpoint simple pour vérifier que le Worker est en ligne
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Serveur multijoueur Dakoumbé opérationnel.", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    const roomCode = (url.searchParams.get("room") || "DEFAULT")
      .trim()
      .toUpperCase()
      .slice(0, 16);

    const id = env.ROOMS.idFromName(roomCode);
    const stub = env.ROOMS.get(id);
    return stub.fetch(request);
  }
};

export class RoomDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const uid = (url.searchParams.get("uid") || crypto.randomUUID()).slice(0, 64);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // WebSocket Hibernation API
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

    // Réponse au ping du jeu (sans remettre le sender du client, sinon le jeu l'ignore)
    if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t: data.t, sender: "server" }));
      return;
    }

    // Relai du message à tous les autres joueurs du même salon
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
