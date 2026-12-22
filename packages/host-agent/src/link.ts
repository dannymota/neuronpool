import { ATTEMPT_HEADER, HOST_ID_HEADER, LINE_PING_MS, LINE_QUIET_MS, LINK_PING, LINK_PING_MS, LINK_PONG, LINK_QUIET_MS, LINK_RING, type LinePiece, readLineNews } from "@neuronpool/shared";
import { AnswerStoppedError, JobGoneError } from "./abort";

const OPEN_WAIT_MS = 8_000;
const SOONEST_RETRY_MS = 1_000;
const LATEST_RETRY_MS = 60_000;
const LINE_TRIES = 4;
const BLOCKED_AFTER = 3;

type Wired = { socket: WebSocket; close(): void };

const addressFor = (apiUrl: string, path: string) => `${apiUrl.replace(/^http/, "ws")}${path}`;

function later(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const napFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Wire = {
  url: string;
  token: string;
  host?: string;
  attempt?: number;
  pingMs: number;
  quietMs: number;
  onText(text: string): void;
  onClose(): void;
};

function openWire(wire: Wire): Promise<Wired> {
  const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new Socket(wire.url, {
    headers: {
      Authorization: `Bearer ${wire.token}`,
      ...(wire.host ? { [HOST_ID_HEADER]: wire.host } : {}),
      ...(wire.attempt === undefined ? {} : { [ATTEMPT_HEADER]: String(wire.attempt) }),
    },
  });
  return new Promise((resolve, reject) => {
    let heardAt = performance.now();
    let opened = false;
    let closed = false;
    let pings: NodeJS.Timeout | undefined;
    const over = () => {
      if (closed) return;
      closed = true;
      clearTimeout(limit);
      clearInterval(pings);
      try {
        socket.close();
      } catch {
      }
      if (opened) wire.onClose();
      else reject(new Error("link closed"));
    };
    const limit = setTimeout(over, OPEN_WAIT_MS);
    socket.addEventListener("open", () => {
      opened = true;
      heardAt = performance.now();
      clearTimeout(limit);
      pings = setInterval(() => {
        if (performance.now() - heardAt > wire.quietMs) over();
        else if (socket.readyState === WebSocket.OPEN) socket.send(LINK_PING);
      }, wire.pingMs);
      resolve({ socket, close: over });
    });
    socket.addEventListener("message", ({ data }) => {
      heardAt = performance.now();
      if (typeof data === "string" && data !== LINK_PONG) wire.onText(data);
    });
    socket.addEventListener("close", over);
    socket.addEventListener("error", over);
  });
}

export class ComputerLink {
  private wired: Wired | null = null;
  private stopped = false;

  constructor(
    private readonly opts: { apiUrl: string; token: string; host: string; onRing(): void; onChange(open: boolean): void; refused?(): boolean; onBlocked?(): boolean; nap?(ms: number): Promise<void> },
  ) {}

  get open(): boolean {
    return this.wired !== null;
  }

  async run(): Promise<void> {
    let wait = SOONEST_RETRY_MS;
    let failed = 0;
    let told = false;
    while (!this.stopped) {
      if (this.opts.refused?.()) {
        await napFor(SOONEST_RETRY_MS);
        continue;
      }
      const closed = later();
      try {
        this.wired = await openWire({
          url: addressFor(this.opts.apiUrl, `/v1/host/link?host_id=${encodeURIComponent(this.opts.host)}`),
          token: this.opts.token,
          pingMs: LINK_PING_MS,
          quietMs: LINK_QUIET_MS,
          onText: (text) => {
            if (text === LINK_RING) this.opts.onRing();
          },
          onClose: closed.resolve,
        });
        wait = SOONEST_RETRY_MS;
        failed = 0;
        told = true;
        this.opts.onChange(true);
        this.opts.onRing();
        await closed.promise;
        this.wired = null;
        this.opts.onChange(false);
      } catch {
        this.wired = null;
        wait = Math.min(LATEST_RETRY_MS, wait * 2);
        failed += 1;
        if (!told && failed >= BLOCKED_AFTER) told = this.opts.onBlocked?.() ?? true;
      }
      if (!this.stopped) await (this.opts.nap ?? napFor)(wait * (0.5 + Math.random() / 2));
    }
  }

  stop(): void {
    this.stopped = true;
    this.wired?.socket.close(1000);
  }
}

export class AnswerLine {
  private readonly pieces: string[] = [];
  private wired: Wired | null = null;
  private sent = 0;
  private problem: Error | null = null;
  private finished = false;

  private constructor(
    private readonly job: string,
    private readonly reach: () => Promise<"held" | "gone">,
    private readonly wire: Omit<Wire, "onText" | "onClose">,
  ) {}

  static async open(opts: { apiUrl: string; token: string; host?: string; attempt?: number; job: string; stillHeld: () => Promise<"held" | "gone"> }): Promise<AnswerLine> {
    const line = new AnswerLine(opts.job, opts.stillHeld, {
      url: addressFor(opts.apiUrl, `/v1/host/jobs/${opts.job}/line`),
      token: opts.token,
      host: opts.host,
      attempt: opts.attempt,
      pingMs: LINE_PING_MS,
      quietMs: LINE_QUIET_MS,
    });
    await line.connect();
    return line;
  }

  private async connect(): Promise<void> {
    const ready = later();
    ready.promise.catch(() => {});
    const limit = setTimeout(() => ready.reject(new Error("line unanswered")), OPEN_WAIT_MS);
    const wired = await openWire({
      ...this.wire,
      onText: (text) => {
        const news = readLineNews(text);
        if (!news) return;
        if ("stop" in news) {
          this.problem = new AnswerStoppedError(this.job);
          return;
        }
        this.sent = news.from;
        ready.resolve();
      },
      onClose: () => {
        ready.reject(new Error("line closed"));
        if (this.wired !== wired) return;
        this.wired = null;
        if (!this.finished) void this.comeBack();
      },
    });
    try {
      await ready.promise;
    } catch (error) {
      wired.close();
      throw error;
    } finally {
      clearTimeout(limit);
    }
    this.wired = wired;
    this.flush();
  }

  private async comeBack(): Promise<void> {
    for (let attempt = 0; attempt < LINE_TRIES && !this.finished; attempt += 1) {
      if (attempt > 0) await napFor(500 * 2 ** attempt);
      try {
        await this.connect();
        return;
      } catch {
        if ((await this.reach().catch(() => "held")) === "gone") break;
      }
    }
    if (!this.finished) this.problem ??= new JobGoneError(this.job, 409);
  }

  private flush(): void {
    while (this.wired?.socket.readyState === WebSocket.OPEN && this.sent < this.pieces.length) {
      this.wired.socket.send(this.pieces[this.sent]!);
      this.sent += 1;
    }
  }

  say(piece: LinePiece): void {
    if (this.problem) throw this.problem;
    this.pieces.push(JSON.stringify(piece));
    this.flush();
  }

  async delivered(): Promise<number> {
    for (let waited = 0; waited < OPEN_WAIT_MS && !this.problem && this.sent < this.pieces.length; waited += 50) await napFor(50);
    return this.pieces.length;
  }

  close(): void {
    this.finished = true;
    this.wired?.socket.close(1000);
  }
}
