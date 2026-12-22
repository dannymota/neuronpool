import { DurableObject } from "cloudflare:workers";
import { LINK_PING, LINK_PONG, LINK_QUIET_MS, LINK_RETURN_MS, LINK_RING } from "@neuronpool/shared";
import { D1Store } from "../storage/d1-store";
import type { Bindings } from "../types";
import type { RingAnswer } from "./ring";

type Tag = { host: string; since: number };

const SAID_GOODBYE = 1000;

export class ComputerLink extends DurableObject<Bindings> {
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(LINK_PING, LINK_PONG));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === `/${LINK_RING}`) return Response.json({ answer: await this.ring() });
    const host = url.searchParams.get("host");
    if (!host || request.headers.get("Upgrade") !== "websocket") return new Response("not found", { status: 404 });
    this.awake(Date.now());
    const { 0: theirs, 1: ours } = new WebSocketPair();
    this.ctx.acceptWebSocket(ours);
    ours.serializeAttachment({ host, since: Date.now() } satisfies Tag);
    await this.ctx.storage.deleteAlarm();
    return new Response(null, { status: 101, webSocket: theirs });
  }

  private awake(now: number): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => {
      const tag = socket.deserializeAttachment() as Tag | null;
      const heard = Math.max(tag?.since ?? 0, this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0);
      if (socket.readyState === WebSocket.OPEN && now - heard <= LINK_QUIET_MS) return true;
      socket.close(4001, "quiet");
      return false;
    });
  }

  private async ring(): Promise<RingAnswer> {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return (await this.ctx.storage.getAlarm()) === null ? "unlinked" : "gone";
    const host = (sockets[0]!.deserializeAttachment() as Tag).host;
    const open = this.awake(Date.now());
    for (const socket of open) socket.send(LINK_RING);
    if (open.length > 0) return "heard";
    await this.left(host);
    return "gone";
  }

  private async left(host: string): Promise<void> {
    await this.ctx.storage.delete("host");
    await new D1Store(this.env.DB).hostLeft(host, Date.now());
  }

  async webSocketMessage(): Promise<void> {}

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    const others = this.ctx.getWebSockets().filter((other) => other !== socket && other.readyState === WebSocket.OPEN);
    try {
      socket.close(SAID_GOODBYE);
    } catch {
    }
    if (others.length > 0) return;
    const tag = socket.deserializeAttachment() as Tag | null;
    if (!tag) return;
    if (code === SAID_GOODBYE) return this.left(tag.host);
    await this.ctx.storage.put("host", tag.host);
    await this.ctx.storage.setAlarm(Date.now() + LINK_RETURN_MS);
  }

  webSocketError(socket: WebSocket): Promise<void> {
    return this.webSocketClose(socket, 1006);
  }

  async alarm(): Promise<void> {
    const host = await this.ctx.storage.get<string>("host");
    if (host && this.ctx.getWebSockets().length === 0) await this.left(host);
  }
}
