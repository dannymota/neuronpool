import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EARNINGS_HOLDBACK_MS } from "@neuronpool/shared";
import type { HostBalance, HostEarningsResponse } from "./client";
import { configDir, loadConfig, saveConfig, type HostConfig, type HostIdleConfig } from "./config";
import { parseWindow, ScheduleParseError } from "./schedule";
import { applyAutostart, isServiceInstalled } from "./service";

export const DEFAULT_IPC_PORT = 18765;

export const IPC_TOKEN_HEADER = "x-neuronpool-ipc-token";

export type IpcAuthFile = {
  host: "127.0.0.1";
  port: number;
  token: string;
};

export type IpcPausedReason = "schedule" | "owner_active" | "unknown_idle" | "manual";

export type IpcRuntimeSnapshot = {
  online: boolean;
  models: string[];
  model?: string | null;
  jobsInFlight: number;
  jobsToday: number;
  hostId?: string | null;
};

export type IpcEarnings = {
  today_microusd: number;
  today_jobs: number;
  last7d_microusd: number;
  last7d_jobs: number;
  last7d_tokens: number;
  released_microusd: number;
  held_microusd: number;
};

export type IpcPoolHost = {
  id: string;
  online: boolean;
  hostname?: string | null;
  os?: string | null;
  runner?: string | null;
  revoked_at?: number | null;
};

export type IpcPoolSnapshot = {
  id: string;
  name: string;
  role: string;
  split_mode?: string;
  allow_public_spend?: number;
  members: number;
  hosts: IpcPoolHost[];
  online_hosts: number;
  invite_url: string | null;
};

export type IpcState = {
  online: boolean;
  model: string | null;
  models: string[];
  jobs_in_flight: number;
  jobs_today: number;
  paused_reason: IpcPausedReason | null;
  state: string;
  earnings_today_microusd: number;
  earnings_7d_microusd: number;
  jobs_7d: number;
  tokens_7d: number;
  released_microusd: number;
  held_microusd: number;
  pool: IpcPoolSnapshot | null;
  schedule: { windows: string[]; paused: boolean };
  idle: { pause_after_minutes: number | null; assume_idle_when_unknown: boolean; stop_runner: boolean };
  autostart: boolean;
  host_id: string | null;
};

export type IpcConfigPatch = {
  schedule?: { windows?: string[]; paused?: boolean };
  idle?: {
    pause_after_minutes?: number | null;
    assume_idle_when_unknown?: boolean;
    stop_runner?: boolean;
  };
  autostart?: boolean;
};

export type IpcJobEvent = {
  id: string;
  model: string;
  status: "started" | "completed" | "failed";
};

export class AutostartError extends Error {
  constructor(enabled: boolean, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`start at login could not be ${enabled ? "turned on" : "turned off"}: ${detail}`);
    this.name = "AutostartError";
  }
}

export type IpcHandlers = {
  getState(): IpcState | Promise<IpcState>;
  pause(): IpcState | Promise<IpcState>;
  resume(): IpcState | Promise<IpcState>;
  applyConfig(patch: IpcConfigPatch): IpcState | Promise<IpcState>;
};

export type IpcServerHandle = {
  host: "127.0.0.1";
  port: number;
  token: string;
  url: string;
  close(): Promise<void>;
  emitState(): void;
  emitJob(event: IpcJobEvent): void;
};

export type IpcEarningsClient = {
  getBalance(): Promise<HostBalance>;
  getHostEarnings(since?: number, limit?: number): Promise<HostEarningsResponse>;
};

export type IpcPoolClient = {
  poolDetail(poolId: string): Promise<{
    pool: {
      id: string;
      name: string;
      role: string;
      split_mode?: string;
      allow_public_spend?: number;
    };
    members: Array<{ account_id: string; role: string }>;
    hosts: IpcPoolHost[];
    counts: { members: number; hosts: number; online_hosts: number };
  }>;
  listPoolInvites?(poolId: string): Promise<{
    invites: Array<{ url: string; role: string; uses?: number; max_uses?: number | null; revoked_at: number | null; expires_at: number | null }>;
  }>;
};

export type IpcGate = {
  state: string;
  pausedReason: IpcPausedReason | null;
};

const EMPTY_EARNINGS: IpcEarnings = {
  today_microusd: 0,
  today_jobs: 0,
  last7d_microusd: 0,
  last7d_jobs: 0,
  last7d_tokens: 0,
  released_microusd: 0,
  held_microusd: 0,
};

export function ipcAuthPath(dir: string = configDir()): string {
  return path.join(dir, "ipc.json");
}

export function loadOrCreateIpcAuth(dir: string = configDir(), port?: number): IpcAuthFile {
  const file = ipcAuthPath(dir);
  let existing: Partial<IpcAuthFile> = {};
  if (fs.existsSync(file)) {
    try {
      existing = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<IpcAuthFile>;
    } catch {
      existing = {};
    }
  }
  const token =
    typeof existing.token === "string" && existing.token.length >= 16
      ? existing.token
      : randomBytes(32).toString("hex");
  const auth: IpcAuthFile = {
    host: "127.0.0.1",
    port: port ?? (typeof existing.port === "number" && existing.port > 0 ? existing.port : DEFAULT_IPC_PORT),
    token,
  };
  writeIpcAuth(file, auth);
  return auth;
}

export function writeIpcAuth(file: string, auth: IpcAuthFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(auth, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
  }
}

export function extractIpcToken(req: IncomingMessage): string | null {
  const bearer = req.headers.authorization;
  if (typeof bearer === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(bearer.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const header = req.headers[IPC_TOKEN_HEADER];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return null;
}

export function tokensEqual(provided: string, expected: string): boolean {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function isLoopbackAddress(addr?: string | null): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function sanitizeJobEvent(event: IpcJobEvent): IpcJobEvent {
  return { id: String(event.id), model: String(event.model), status: event.status };
}

const EARNINGS_KEPT_MS = 5 * 60_000;

export function emptyEarnings(): IpcEarnings {
  return { ...EMPTY_EARNINGS };
}

export async function fetchIpcEarnings(client: IpcEarningsClient, now: number = Date.now()): Promise<IpcEarnings> {
  const since = now - EARNINGS_HOLDBACK_MS;
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const [balance, week, today] = await Promise.all([
    client.getBalance(),
    client.getHostEarnings(since, 0),
    client.getHostEarnings(startOfDay.getTime(), 0),
  ]);
  return {
    today_microusd: today.totals.earned_microusd,
    today_jobs: today.totals.jobs,
    last7d_microusd: week.totals.earned_microusd,
    last7d_jobs: week.totals.jobs,
    last7d_tokens: week.totals.total_tokens,
    released_microusd: balance.host_earnings_microusd,
    held_microusd: balance.host_held_microusd ?? 0,
  };
}

export async function fetchIpcPool(
  client: IpcPoolClient,
  cfg: HostConfig,
  now: number = Date.now(),
): Promise<IpcPoolSnapshot | null> {
  if (!cfg.poolId) return null;
  const detail = await client.poolDetail(cfg.poolId);
  let inviteUrl: string | null = null;
  if (client.listPoolInvites) {
    try {
      const { invites } = await client.listPoolInvites(cfg.poolId);
      const live = invites.find((inv) => {
        if (inv.revoked_at != null || inv.role !== "member") return false;
        if (inv.max_uses != null && (inv.uses ?? 0) >= inv.max_uses) return false;
        if (inv.expires_at != null && inv.expires_at <= now) return false;
        return typeof inv.url === "string" && inv.url.length > 0;
      });
      inviteUrl = live?.url ?? null;
    } catch {
      inviteUrl = null;
    }
  }
  return {
    id: detail.pool.id,
    name: detail.pool.name,
    role: detail.pool.role,
    split_mode: detail.pool.split_mode,
    allow_public_spend: detail.pool.allow_public_spend,
    members: detail.counts.members,
    hosts: detail.hosts.map((h) => ({
      id: h.id,
      online: h.online,
      hostname: h.hostname ?? null,
      os: h.os ?? null,
      runner: h.runner ?? null,
      revoked_at: h.revoked_at ?? null,
    })),
    online_hosts: detail.counts.online_hosts,
    invite_url: inviteUrl,
  };
}

export function applyIpcConfigPatch(cfg: HostConfig, patch: IpcConfigPatch): HostConfig {
  if (patch.schedule) {
    const windows = patch.schedule.windows ?? cfg.schedule?.windows ?? [];
    for (const spec of windows) parseWindow(spec);
    cfg.schedule = {
      windows,
      paused: patch.schedule.paused ?? cfg.schedule?.paused,
    };
  }
  if (patch.idle) {
    const idle: HostIdleConfig = { ...cfg.idle };
    if ("pause_after_minutes" in patch.idle) {
      const minutes = patch.idle.pause_after_minutes;
      if (minutes == null || minutes <= 0) delete idle.pause_after_minutes;
      else idle.pause_after_minutes = minutes;
    }
    if (typeof patch.idle.assume_idle_when_unknown === "boolean") {
      idle.assume_idle_when_unknown = patch.idle.assume_idle_when_unknown;
    }
    if (typeof patch.idle.stop_runner === "boolean") idle.stop_runner = patch.idle.stop_runner;
    cfg.idle = idle;
  }
  if (typeof patch.autostart === "boolean") cfg.autostart = patch.autostart;
  return cfg;
}

export function createDaemonIpcHandlers(opts: {
  runtime: () => IpcRuntimeSnapshot;
  gate: (cfg: HostConfig) => IpcGate;
  earnings?: () => Promise<IpcEarnings>;
  pool?: () => Promise<IpcPoolSnapshot | null>;
  load?: () => HostConfig;
  save?: (cfg: HostConfig) => void;
  autostart?: (enabled: boolean, cfg: HostConfig) => void;
  installed?: () => boolean;
}): IpcHandlers {
  const load = opts.load ?? loadConfig;
  const save = opts.save ?? saveConfig;
  const autostart = opts.autostart ?? ((enabled) => applyAutostart(enabled));
  const installed = opts.installed ?? (() => isServiceInstalled());
  let earningsCache: { at: number; value: IpcEarnings } | null = null;
  let poolCache: { at: number; value: IpcPoolSnapshot | null } | null = null;

  const cached = async <T>(
    slot: { at: number; value: T } | null,
    fetch: (() => Promise<T>) | undefined,
    fallback: T,
    ttlMs: number,
  ): Promise<{ slot: { at: number; value: T } | null; value: T }> => {
    const now = Date.now();
    if (slot && now - slot.at < ttlMs) return { slot, value: slot.value };
    if (!fetch) return { slot, value: fallback };
    try {
      const value = await fetch();
      return { slot: { at: now, value }, value };
    } catch {
      return { slot, value: slot?.value ?? fallback };
    }
  };

  const buildState = async (): Promise<IpcState> => {
    const cfg = load();
    const gate = opts.gate(cfg);
    const live = opts.runtime();
    const earnings = await cached(earningsCache, opts.earnings, emptyEarnings(), EARNINGS_KEPT_MS);
    earningsCache = earnings.slot;
    const pool = await cached(poolCache, opts.pool, null, 15_000);
    poolCache = pool.slot;
    const model = live.model ?? live.models[0] ?? cfg.models?.[0] ?? null;
    return {
      online: live.online,
      model,
      models: live.models.length ? live.models : (cfg.models ?? []),
      jobs_in_flight: live.jobsInFlight,
      jobs_today: Math.max(live.jobsToday, earnings.value.today_jobs),
      paused_reason: gate.pausedReason,
      state: gate.state,
      earnings_today_microusd: earnings.value.today_microusd,
      earnings_7d_microusd: earnings.value.last7d_microusd,
      jobs_7d: earnings.value.last7d_jobs,
      tokens_7d: earnings.value.last7d_tokens,
      released_microusd: earnings.value.released_microusd,
      held_microusd: earnings.value.held_microusd,
      pool: pool.value,
      schedule: {
        windows: cfg.schedule?.windows ?? [],
        paused: cfg.schedule?.paused === true,
      },
      idle: {
        pause_after_minutes: cfg.idle?.pause_after_minutes ?? null,
        assume_idle_when_unknown: cfg.idle?.assume_idle_when_unknown === true,
        stop_runner: cfg.idle?.stop_runner === true,
      },
      autostart: cfg.autostart === true || installed(),
      host_id: live.hostId ?? cfg.hostId ?? null,
    };
  };

  return {
    getState: () => buildState(),
    pause: () => {
      const cfg = load();
      cfg.schedule = { windows: cfg.schedule?.windows ?? [], ...cfg.schedule, paused: true };
      save(cfg);
      return buildState();
    },
    resume: () => {
      const cfg = load();
      cfg.schedule = { windows: cfg.schedule?.windows ?? [], ...cfg.schedule, paused: false };
      save(cfg);
      return buildState();
    },
    applyConfig: (patch) => {
      const cfg = applyIpcConfigPatch(load(), patch);
      if (typeof patch.autostart === "boolean") {
        try {
          autostart(patch.autostart, cfg);
        } catch (err) {
          throw new AutostartError(patch.autostart, err);
        }
      }
      save(cfg);
      return buildState();
    },
  };
}

export async function startIpcServer(opts: {
  handlers: IpcHandlers;
  dir?: string;
  port?: number;
  token?: string;
}): Promise<IpcServerHandle> {
  const dir = opts.dir ?? configDir();
    const envPort = Number(process.env.NEURONPOOL_IPC_PORT || "");
    const preferred = opts.port ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : undefined);
  const auth = loadOrCreateIpcAuth(dir, preferred);
  const token = opts.token ?? auth.token;
  const clients = new Set<ServerResponse>();

  const writeJson = (res: ServerResponse, status: number, body: unknown) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  };

  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try {
        res.write(frame);
      } catch {
        clients.delete(res);
      }
    }
  };

  const server: Server = createServer(async (req, res) => {
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        writeJson(res, 403, { error: "loopback_only" });
        return;
      }
      applyLoopbackCors(req, res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      const provided = extractIpcToken(req);
      if (!provided) {
        writeJson(res, 401, { error: "missing_token" });
        return;
      }
      if (!tokensEqual(provided, token)) {
        writeJson(res, 401, { error: "invalid_token" });
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const route = `${req.method ?? "GET"} ${url.pathname}`;

      if (route === "GET /state") {
        writeJson(res, 200, await opts.handlers.getState());
        return;
      }
      if (route === "POST /pause") {
        const state = await opts.handlers.pause();
        broadcast("state", state);
        writeJson(res, 200, state);
        return;
      }
      if (route === "POST /resume") {
        const state = await opts.handlers.resume();
        broadcast("state", state);
        writeJson(res, 200, state);
        return;
      }
      if (route === "POST /config") {
        const raw = await readBody(req);
        let patch: IpcConfigPatch = {};
        if (raw.trim()) {
          const parsed = parsedOrNull(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            writeJson(res, 400, { error: "invalid_body" });
            return;
          }
          patch = parsed as IpcConfigPatch;
        }
        try {
          const state = await opts.handlers.applyConfig(patch);
          broadcast("state", state);
          writeJson(res, 200, state);
        } catch (err) {
          if (err instanceof AutostartError) {
            writeJson(res, 500, { error: "autostart_failed", message: err.message });
            return;
          }
          const message = err instanceof ScheduleParseError || err instanceof Error ? err.message : "invalid_config";
          writeJson(res, 400, { error: "invalid_config", message });
        }
        return;
      }
      if (route === "GET /events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write("retry: 2000\n\n");
        clients.add(res);
        req.on("close", () => clients.delete(res));
        try {
          res.write(`event: state\ndata: ${JSON.stringify(await opts.handlers.getState())}\n\n`);
        } catch {
          res.write(`event: error\ndata: ${JSON.stringify({ error: "state_unavailable" })}\n\n`);
        }
        return;
      }

      writeJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        res.setHeader("Connection", "close");
        writeJson(res, 413, { error: "body_too_large" });
      } else if (!res.headersSent) {
        writeJson(res, 500, { error: "ipc_error", message: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    }
  });

  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("error", onError);
        reject(err);
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });

  const requested = opts.port ?? preferred ?? auth.port;
  try {
    await listen(requested);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (requested !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
      await listen(0);
    } else {
      throw err;
    }
  }

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : requested;
  writeIpcAuth(ipcAuthPath(dir), { host: "127.0.0.1", port, token });

  return {
    host: "127.0.0.1",
    port,
    token,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        for (const res of clients) {
          try {
            res.end();
          } catch {
          }
        }
        clients.clear();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
    emitState: () => {
      void Promise.resolve(opts.handlers.getState()).then(
        (state) => broadcast("state", state),
        () => undefined,
      );
    },
    emitJob: (event) => broadcast("job", sanitizeJobEvent(event)),
  };
}

function applyLoopbackCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (typeof origin === "string" && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Headers", `Authorization, ${IPC_TOKEN_HEADER}, Content-Type`);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
}

class BodyTooLarge extends Error {}

function parsedOrNull(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const READ_TO_THE_END_BYTES = 16 * 1024 * 1024;

function readBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        if (size > READ_TO_THE_END_BYTES) reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => (size > maxBytes ? reject(new BodyTooLarge()) : resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}
