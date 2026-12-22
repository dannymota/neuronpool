import { DurableObject } from "cloudflare:workers";
import { LINE_PING_MS, LINE_QUIET_MS, LINK_PING, LINK_PONG, type LinePiece, isSealedEnvelope, type SealedEnvelope } from "@neuronpool/shared";
import { D1Store } from "../storage/d1-store";
import type { Bindings } from "../types";
import { MemoryJobHub, type LineAbout } from "./job-hub";

export class JobBridge extends DurableObject<Bindings> {
  private hub = new MemoryJobHub({ relay: true });

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.replace(/^\//, "");
    const id = url.searchParams.get("job") ?? this.ctx.id.toString();
    if (action === "wait") {
      const stream = url.searchParams.get("stream") === "1";
      const timeout = Number(url.searchParams.get("timeout") ?? 180000);
      const includeUsage = url.searchParams.get("include_usage") === "1";
      const model = url.searchParams.get("model") ?? undefined;
      return this.hub.wait(id, stream, timeout, { includeUsage, model, reader: request.signal });
    }
    if (action === "push") {
      const body = (await request.json()) as { content?: string; sealed?: SealedEnvelope; attempt?: number; piece?: number };
      const heard = isSealedEnvelope(body.sealed) ? await this.hub.push(id, "", body.sealed, body.attempt, body.piece) : await this.hub.push(id, body.content ?? "", undefined, body.attempt, body.piece);
      return Response.json({ ok: true, ...heard });
    }
    if (action === "complete") {
      const body = (await request.json()) as { result?: unknown; sealed?: SealedEnvelope; pieces?: number; attempt?: number; counts?: { prompt: number; completion: number } };
      if (isSealedEnvelope(body.sealed)) {
        await this.hub.complete(id, undefined, body.sealed, body.pieces, body.attempt, body.counts);
      } else {
        await this.hub.complete(id, body.result, undefined, body.pieces, body.attempt, body.counts);
      }
      return Response.json({ ok: true });
    }
    if (action === "fail") {
      const body = (await request.json()) as { error: string; terminal?: boolean };
      await this.hub.fail(id, body.error, body.terminal === true);
      return Response.json({ ok: true });
    }
    if (action === "watch") {
      const timeout = Number(url.searchParams.get("timeout") ?? 10_000);
      const event = await this.hub.watchFirst(id, timeout);
      return Response.json({ event });
    }
    if (action === "end") return Response.json({ event: await this.hub.watchEnd(id, Number(url.searchParams.get("timeout") ?? 60_000)) });
    if (action === "said") return Response.json({ items: this.hub.pushed(id) });
    if (action === "let-go") {
      const released = await this.hub.letGo(id, Number(url.searchParams.get("attempt") ?? 0), url.searchParams.get("unless_spoken") === "1");
      return Response.json({ released });
    }
    if (action === "line" && request.headers.get("Upgrade") === "websocket") {
      return this.line(id, { job: url.searchParams.get("job") ?? "", host: url.searchParams.get("host") ?? "", counts: url.searchParams.get("counts") === "1", stopAt: Number(url.searchParams.get("stop_at") ?? 0), attempt: Number(url.searchParams.get("attempt") ?? 0) });
    }
    return new Response("not found", { status: 404 });
  }

  private line(id: string, about: LineAbout): Response {
    const { 0: theirs, 1: ours } = new WebSocketPair();
    ours.accept();
    let heardAt = Date.now();
    const ear = this.hub.connectLine(
      id,
      {
        tell: (news) => {
          if (ours.readyState === WebSocket.OPEN) ours.send(JSON.stringify(news));
        },
        close: () => ours.close(1000),
      },
      about,
    );
    const over = () => {
      clearInterval(quiet);
      ear.lost();
    };
    const quiet = setInterval(() => {
      if (Date.now() - heardAt <= LINE_QUIET_MS) return;
      ours.close(4001, "quiet");
      over();
    }, LINE_PING_MS);
    ours.addEventListener("message", ({ data }) => {
      heardAt = Date.now();
      if (data === LINK_PING) return ours.send(LINK_PONG);
      const piece = readPiece(data);
      if (!piece) return;
      this.ctx.waitUntil(
        ear.hear(piece).then(async ({ first }) => {
          if (first) await new D1Store(this.env.DB).recordFirstWords(about.job, Date.now());
        }),
      );
    });
    ours.addEventListener("close", over);
    ours.addEventListener("error", over);
    return new Response(null, { status: 101, webSocket: theirs });
  }
}

function readPiece(data: unknown): LinePiece | null {
  if (typeof data !== "string") return null;
  try {
    const piece = JSON.parse(data) as { words?: unknown; sealed?: unknown };
    if (isSealedEnvelope(piece.sealed)) return { sealed: piece.sealed };
    return typeof piece.words === "string" ? { words: piece.words } : null;
  } catch {
    return null;
  }
}
