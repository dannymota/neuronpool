import { APP_URL, EARNINGS_HOLDBACK_MS, formatUsd, hostKeyRotateMessage, isHostToken, memoryForModels } from "@neuronpool/shared";
import { spawn } from "node:child_process";
import { applyAntiDebugGuard } from "./antidebug";
import { AGENT_VERSION, versionLine } from "./build";
import { configDir, DamagedSettingsError, loadConfig, setAsideDamagedSettings, reachThisComputerDirectly, rememberServer, saveConfig, savedServer, type HostConfig, leaveRoamingProfile } from "./config";
import { looksLikeNetworkError, unreachableCopy, usingServer } from "./reach";
import { loadOrCreateKeys, generateHostKeys, persistKeys, loadKeys, loadNextKeys, saveNextKeys, forgetNextKeys, sign, KeysProblem, type HostKeys } from "./keys";
import { engineNamesText } from "./runners/names";
import { NeuronpoolClient, ServerMoved, type HostBalance, type HostEarningsResponse } from "./client";
import { doctor } from "./doctor";
import { IdleWatch } from "./idle";
import { cameFromElsewhere, machineMark } from "./machine";
import { dayAndTime, nextTransition, parseWindow } from "./schedule";
export { engineAwayCopy } from "./serve";
import { engineAwayCopy, gateFromConfig, hostRegisterCopy, inContainer, introduceComputer, managesModels, serve, servingCopy, TOO_OLD_COPY } from "./serve";
import { detectHardware, type HardwareSummary } from "./hardware";
import { hostOsFor, residentModelIds, resolveRunnerId, RUNNER_UNAVAILABLE } from "./runner";
import { enableHint, installService, isServiceInstalled, serverBehindStaleService, startsWithComputer, startsWithComputerCopy, uninstallService } from "./service";
import { defaultUpdateIo, runUpdate, type UpdateOutcome, type VerifyFailure } from "./update";
import { installCrashReporter, telemetryCommand } from "./telemetry";
import {
  ArtifactPullError,
  formatBytes,
  formatModelList,
  listModels,
  ModelInUseError,
  pull,
  rm,
  type CatalogEntry,
  type ModelListRow,
  type PullResult,
} from "./models";

export type PoolStatusHost = {
  paused?: boolean;
  id: string;
  online: boolean;
  hostname?: string | null;
  name?: string | null;
  os?: string | null;
  runner?: string | null;
  revoked_at?: number | null;
  max_concurrency?: number | null;
  last_heartbeat_at?: number | null;
  models?: string[];
  arch?: string | null;
  hardware?: {
    arch?: string | null;
    gpus?: Array<{ model?: string; vram_gb?: number }>;
  } | null;
};

export type PoolClient = {
  joinPool(code: string): Promise<{ pool: { id: string; name: string; role: string }; joined: boolean }>;
  attachPoolHost(poolId: string, hostId: string): Promise<void>;
  detachPoolHost(poolId: string, hostId: string): Promise<void>;
  pools(): Promise<{ pools: Array<{ id: string }> }>;
  poolDetail(poolId: string): Promise<{
    pool: {
      id: string;
      name: string;
      role: string;
      split_mode?: string;
      allow_public_spend?: number;
      daily_token_quota?: number;
      member_daily_tokens?: number;
      max_concurrency?: number;
    };
    members: Array<{ account_id: string; role: string }>;
    hosts: PoolStatusHost[];
    counts: { members: number; hosts: number; online_hosts: number };
    quota?: {
      used?: number;
      daily_token_quota?: number;
      member_daily_tokens?: number;
      max_concurrency?: number;
    };
    usage?: {
      window_days?: number;
      members?: Array<{ total_tokens?: number }>;
    };
  }>;
};

export function coordinatorErrorCode(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  const start = msg.indexOf("{");
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(msg.slice(start)) as { error?: unknown };
    return typeof parsed.error === "string" && parsed.error ? parsed.error : null;
  } catch {
    return null;
  }
}

const POOL_JOIN_ERROR_COPY: Record<string, string> = {
  invalid_code: "We don't recognize that invite code. Check it and try again.",
  invite_revoked: "That invite was turned off. Ask the pool's owner for a new link.",
  invite_expired: "That invite has expired. Ask the pool's owner for a new link.",
  invite_used_up: "That invite has been used up. Ask the pool's owner for a new link.",
  not_in_organization: "That pool belongs to an organization. Ask one of its admins to add you, then use the invite again.",
  invite_unavailable: "That invite is no longer available. Ask the pool's owner for a new link.",
  unauthorized: "Sign in first. Run: neuronpool login",
  forbidden: "You don't have permission to join that pool.",
  not_found: "That pool isn't available.",
};

export function poolJoinErrorCopy(error: string): string {
  return POOL_JOIN_ERROR_COPY[error] ?? "We couldn't join that pool. Check the invite code and try again.";
}

const POOL_SHARE_ERROR_COPY: Record<string, string> = {
  unknown_host: "This computer isn't in the pool, because it was removed from your account. Run neuronpool login, then neuronpool serve.",
  unauthorized: "This computer isn't in the pool, because it is signed out. Run neuronpool login, then neuronpool serve.",
};

export function poolShareErrorCopy(error: string): string {
  return POOL_SHARE_ERROR_COPY[error] ?? "This computer isn't in the pool yet. Run the same command again.";
}

const POOL_STATUS_ERROR_COPY: Record<string, string> = {
  unauthorized: "Sign in first. Run: neuronpool login",
  not_found: "That pool isn't available. Join one with: neuronpool pool join <code>",
};

export function poolStatusErrorCopy(error: string): string {
  return POOL_STATUS_ERROR_COPY[error] ?? "We couldn't load your pool. Try again.";
}

const POOL_ROLE_COPY: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  auditor: "Auditor",
};

export function poolLeaveCopy(id: string, name?: string | null): string {
  const n = typeof name === "string" ? name.trim() : "";
  return n ? `${n} (${id})` : id;
}

async function poolLeaveLabel(client: PoolClient, id: string): Promise<string> {
  try {
    const detail = await client.poolDetail(id);
    return poolLeaveCopy(id, detail?.pool?.name);
  } catch {
    return id;
  }
}

export function poolRoleCopy(role: string): string {
  return POOL_ROLE_COPY[role] ?? role;
}

export function poolSplitCopy(mode: string | undefined): string {
  return mode === "pro_rata_tokens" ? "Pro-rata" : "Host keeps";
}

export function poolPublicSpendCopy(allow: number | undefined): string {
  return allow === 1 ? "Allowed" : "In-pool only";
}

function poolHostStatusLabel(host: PoolStatusHost): string {
  if (host.revoked_at != null) return "revoked";
  return !host.online ? "offline" : host.paused ? "paused" : "online";
}

function hostModelsCopy(models: string[] | undefined): string {
  if (!models || models.length === 0) return "";
  const first = models.find((id) => typeof id === "string" && id);
  if (!first) return "";
  const extra = models.length > 1 ? ` +${models.length - 1}` : "";
  return `  ${first}${extra}`;
}

function hostHardwareCopy(host: {
  hardware?: { arch?: string | null; gpus?: Array<{ model?: string; vram_gb?: number }> } | null;
  arch?: string | null;
  hostname?: string | null;
  name?: string | null;
  os?: string | null;
}): string {
  if (host.hardware === undefined) return "";
  if (!host.hostname && !host.os) return "";
  const hw = host.hardware && typeof host.hardware === "object" ? host.hardware : null;
  const gpus = Array.isArray(hw?.gpus) ? hw.gpus : [];
  if (gpus.length > 0) {
    return `  ${gpus.map((g) => `${g.model ?? "GPU"} ${Number(g.vram_gb ?? 0)} GB`).join(", ")}`;
  }
  const arch = host.arch ?? hw?.arch;
  return arch ? `  CPU-only (${arch})` : "  CPU-only";
}

function hostReputationCopy(host: {
  reputation?: number;
  probation?: number;
  quarantined?: number;
}): string {
  if (host.reputation === undefined && host.probation === undefined && host.quarantined === undefined) return "";
  const reputation = host.reputation ?? 50;
  const probation = host.probation ?? 1;
  const quarantined = host.quarantined ?? 0;
  if (quarantined === 1) return "  Quarantined";
  if (probation === 1) return `  Probation ${reputation}`;
  if (reputation >= 70) return `  Trusted ${reputation}`;
  return `  Watch ${reputation}`;
}

function hostPublicCopy(host: { sell_idle?: number; revoked_at?: number | null; unverifiable?: number }): string {
  if (host.sell_idle === undefined) return "";
  if (host.revoked_at != null) return "";
  if (host.sell_idle !== 1) return "  public off";
  return host.unverifiable === 1 ? "  public paused (unverifiable; re-checked hourly)" : "  public on";
}

export function formatPoolHostLine(host: PoolStatusHost): string {
  const name = host.name || host.hostname || host.id;
  const runtime = host.os && host.runner ? `  ${host.os} · ${host.runner}` : "";
  const status = poolHostStatusLabel(host);
  let line = `  ${name}${runtime}  ${status}`;
  if (host.max_concurrency != null) line += `  job cap ${host.max_concurrency}`;
  line += hostModelsCopy(host.models);
  line += hostHardwareCopy(host);
  if (status === "revoked" && host.revoked_at != null) {
    line += `  ${localTime(host.revoked_at)}`;
  } else if (host.last_heartbeat_at !== undefined) {
    line += `  last seen ${lastSeenCopy(host.last_heartbeat_at)}`;
  }
  return line;
}

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatPoolQuotaLines(detail: {
  pool: {
    daily_token_quota?: number;
    member_daily_tokens?: number;
    max_concurrency?: number;
  };
  quota?: {
    used?: number;
    daily_token_quota?: number;
    member_daily_tokens?: number;
    max_concurrency?: number;
  };
}): string[] {
  const used = detail.quota?.used;
  const daily = detail.quota?.daily_token_quota ?? detail.pool.daily_token_quota;
  const member = detail.quota?.member_daily_tokens ?? detail.pool.member_daily_tokens;
  const inflight = detail.quota?.max_concurrency ?? detail.pool.max_concurrency;
  if (daily == null && member == null && inflight == null) return [];
  const lines: string[] = [];
  if (daily != null) {
    const usedBit = used == null ? "" : `${formatCount(used)} of `;
    lines.push(`quota  ${usedBit}${formatCount(daily)} free tokens today`);
  }
  const extras: string[] = [];
  if (member != null) extras.push(`each member ${formatCount(member)}/day`);
  if (inflight != null) extras.push(`${inflight} in-flight`);
  if (extras.length) {
    lines.push(daily != null ? `       ${extras.join(" · ")}` : `quota  ${extras.join(" · ")}`);
  }
  return lines;
}

export function formatPoolUsageLine(detail: {
  usage?: {
    window_days?: number;
    members?: Array<{ total_tokens?: number }>;
  };
}): string | null {
  const members = detail.usage?.members;
  if (!members) return null;
  const total = members.reduce((sum, m) => sum + (m.total_tokens ?? 0), 0);
  const days = detail.usage?.window_days ?? 7;
  return `tokens  ${formatCount(total)} · ${days}d`;
}

export function formatPoolCountLines(counts: {
  members: number;
  hosts: number;
  online_hosts: number;
}): string[] {
  return [
    `members  ${formatCount(counts.members)}`,
    `hosts    ${formatCount(counts.online_hosts)} online / ${formatCount(counts.hosts)}`,
  ];
}

const KEYS_ROTATE_ERROR_COPY: Record<string, string> = {
  unauthorized: "Sign in first. Run: neuronpool login",
  unknown_host: "We don't know this computer. Run neuronpool serve first, or pass --host-id.",
  host_revoked: "This computer was removed from your account. Add it again with: neuronpool login",
  missing_fields: "That didn't finish. Run neuronpool keys rotate again.",
  missing_keys: "NeuronPool has no keys for this computer. Run neuronpool login, then neuronpool serve.",
  bad_signature: "The new keys were not accepted. Run neuronpool keys rotate again.",
};

export function keysRotateErrorCopy(error: string): string {
  return KEYS_ROTATE_ERROR_COPY[error] ?? "We couldn't replace this computer's keys. Try again.";
}

const HOST_REGISTER_ERROR_COPY: Record<string, string> = {
  unauthorized: "Sign in first. Run: neuronpool login",
  host_revoked: "This computer was removed from your account. Run neuronpool login, then neuronpool serve.",
  keys_changed: "This computer's keys are not the ones it had before. Run neuronpool login, then neuronpool serve.",
  not_pool_member: "Your account is not in that pool. Join with: neuronpool pool join <code>",
  invalid_runtime: "This server can't use the model program on this computer.",
};

export function serveErrorCopy(error: string): string {
  return HOST_REGISTER_ERROR_COPY[error] ?? "We couldn't add this computer. Try again.";
}

const STATUS_ERROR_COPY: Record<string, string> = {
  unauthorized: "Sign in first. Run: neuronpool login",
};

export function statusErrorCopy(error: string): string {
  return STATUS_ERROR_COPY[error] ?? "We couldn't load your computers. Try again.";
}

const EARNINGS_ERROR_COPY: Record<string, string> = {
  unauthorized: "Sign in first. Run: neuronpool login",
};

export function earningsErrorCopy(error: string): string {
  return EARNINGS_ERROR_COPY[error] ?? "We couldn't load your earnings. Try again.";
}

function printCoordinatorFailure(
  err: unknown,
  copy: (error: string) => string,
  fallback: string,
): void {
  const code = coordinatorErrorCode(err);
  if (code) {
    console.error(code === "upgrade_required" ? TOO_OLD_COPY : copy(code));
    return;
  }
  if (looksLikeNetworkError(err)) {
    console.error(unreachableCopy(err));
    return;
  }
  if (err instanceof SyntaxError) {
    console.error("The server sent an answer this app can't read. Try again in a minute.");
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg && /\s/.test(msg) && !/^[a-z]+(?: [a-z]+)? \d+:/i.test(msg)) {
    console.error(msg);
    return;
  }
  console.error(fallback);
}

export async function poolCommand(
  args: string[],
  cfg: HostConfig,
  client: PoolClient,
  save: (cfg: HostConfig) => void = saveConfig,
): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "join": {
      const asked = flag(rest, "--code") ?? rest[0];
      const code = asked && inviteCodeFrom(asked);
      if (!code) {
        console.error("usage: neuronpool pool join <code or link>");
        process.exit(1);
        return;
      }
      try {
        const { pool, joined } = await client.joinPool(code);
        cfg.poolId = pool.id;
        save(cfg);
        console.log(
          joined
            ? `joined pool ${pool.name} (${pool.id}) as ${poolRoleCopy(pool.role)}`
            : `already a member of pool ${pool.name} (${pool.id}) as ${poolRoleCopy(pool.role)}`,
        );
        if (cfg.hostId) {
          try {
            await client.attachPoolHost(pool.id, cfg.hostId);
          } catch (err) {
            printCoordinatorFailure(err, poolShareErrorCopy, poolShareErrorCopy("share_failed"));
            process.exitCode = 1;
            return;
          }
          console.log("This computer now answers the pool's questions.");
        } else {
          console.log("To answer the pool's questions from this computer, run: neuronpool serve");
        }
      } catch (err) {
        printCoordinatorFailure(err, poolJoinErrorCopy, poolJoinErrorCopy("join_failed"));
        process.exit(1);
      }
      return;
    }
    case "leave": {
      if (!cfg.poolId) {
        console.log(`This computer joined no pool from here. See your pools on ${cfg.apiUrl}/dashboard/pools`);
        return;
      }
      const prev = cfg.poolId;
      cfg.poolId = undefined;
      save(cfg);
      const label = await poolLeaveLabel(client, prev);
      if (cfg.hostId) {
        try {
          await client.detachPoolHost(prev, cfg.hostId);
        } catch (err) {
          cfg.poolId = prev;
          save(cfg);
          printCoordinatorFailure(err, poolJoinErrorCopy, "couldn't take this computer out of the pool; try again");
          process.exit(1);
          return;
        }
      }
      console.log(`This computer no longer answers questions from ${label}.`);
      console.log(`You are still a member. To leave the pool, open ${cfg.apiUrl}/pools/${prev}`);
      return;
    }
    case "status": {
      try {
        const ids = cfg.poolId ? [cfg.poolId] : (await client.pools()).pools.map((pool) => pool.id);
        if (ids.length === 0) console.log("You are not in a pool. Join one with: neuronpool pool join <code>");
        for (const [at, id] of ids.entries()) {
          if (at > 0) console.log("");
          const detail = await client.poolDetail(id);
          console.log(`pool ${detail.pool.name} (${detail.pool.id})`);
          console.log(`role   ${poolRoleCopy(detail.pool.role)}`);
          console.log(`split  ${poolSplitCopy(detail.pool.split_mode)}`);
          console.log(`public ${poolPublicSpendCopy(detail.pool.allow_public_spend)}`);
          for (const line of formatPoolQuotaLines(detail)) console.log(line);
          const usageLine = formatPoolUsageLine(detail);
          if (usageLine) console.log(usageLine);
          for (const line of formatPoolCountLines(detail.counts)) console.log(line);
          for (const host of detail.hosts) {
            console.log(formatPoolHostLine(host));
          }
        }
      } catch (err) {
        printCoordinatorFailure(err, poolStatusErrorCopy, poolStatusErrorCopy("status_failed"));
        process.exit(1);
      }
      return;
    }
    default:
      process.exitCode = 1;
      console.error("usage: neuronpool pool <join <code> | leave | status>");
  }
}

const AT_HOME = /^(?:localhost|[^.:/]+\.local|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[)/i;

export function serverAddress(asked: string): string | null {
  const text = asked.trim().replace(/\/+$/, "");
  if (!text || text.startsWith("-")) return null;
  const whole = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `${AT_HOME.test(text) ? "http" : "https"}://${text}`;
  if (!URL.canParse(whole)) return null;
  const { protocol, username, password, hostname } = new URL(whole);
  return (protocol === "https:" || protocol === "http:") && !username && !password && (hostname.includes(".") || hostname.includes(":") || AT_HOME.test(hostname) || whole === text) ? whole : null;
}

export function inviteCodeFrom(asked: string): string {
  const text = asked.trim();
  return (/\/join\/([^/?#\s]+)/i.exec(text)?.[1] ?? text).toLowerCase();
}

export function useServer(cfg: HostConfig, url: string): boolean {
  const next = url.replace(/\/+$/, "");
  const moved = next !== cfg.apiUrl.replace(/\/+$/, "");
  cfg.apiUrl = next;
  if (moved) {
    delete cfg.hostToken;
    delete cfg.hostId;
    delete cfg.poolId;
    delete cfg.freshSignIn;
  }
  usingServer(cfg.apiUrl);
  return moved;
}

const STAYS_HOME = new Set(["login", "logout", "coordinator", "help", "version", "--version", "-v", "pause", "resume", "uninstall-service"]);

export function keyForAnotherServer(cmd: string | undefined, env: NodeJS.ProcessEnv, saved: string | undefined, signedIn: boolean): string | null {
  const wanted = env.NEURONPOOL_API_URL;
  if (!cmd || STAYS_HOME.has(cmd) || !wanted || !saved || !signedIn || env.NEURONPOOL_HOST_TOKEN) return null;
  const plain = (address: string) => address.trim().replace(/\/+$/, "").toLowerCase();
  if (plain(wanted) === plain(saved)) return null;
  return `This computer is signed in to ${saved}, but NEURONPOOL_API_URL is ${wanted}. Sign in there with neuronpool login, or unset NEURONPOOL_API_URL.`;
}

export function coordinatorCommand(args: string[], cfg: HostConfig, save: (cfg: HostConfig) => void = saveConfig): void {
  const [sub, asked] = args;
  const url = serverAddress(asked ?? "");
  if (sub !== "switch" || !url) {
    console.error(sub === "switch" && asked ? `"${asked}" isn't a server address. Write it like https://neuronpool.org or http://192.168.1.20:8787.` : "usage: neuronpool coordinator switch <https://server>");
    process.exitCode = 1;
    return;
  }
  const moved = useServer(cfg, url);
  save(cfg);
  console.log(`This computer now uses ${new URL(cfg.apiUrl).host}.`);
  if (moved || !cfg.hostToken) console.log("Sign in there with neuronpool login, then run neuronpool serve.");
}

export type KeysClient = {
  rotateHostKeys(body: {
    host_id: string;
    sign_pubkey: string;
    seal_pubkey: string;
    handover_sig: string;
  }): Promise<{
    ok: boolean;
    host: { id: string; sign_pubkey: string; seal_pubkey: string; prev_key_valid_until: number };
  }>;
};

export type KeysRotateIo = {
  loadKeys?: () => HostKeys | null;
  generateKeys?: () => HostKeys;
  persistKeys?: (keys: HostKeys) => void;
  nextKeys?: () => HostKeys | null;
  saveNextKeys?: (keys: HostKeys) => void;
  forgetNextKeys?: () => void;
  save?: (cfg: HostConfig) => void;
};

export async function keysCommand(
  args: string[],
  cfg: HostConfig,
  client: KeysClient,
  io: KeysRotateIo = {},
): Promise<void> {
  const [sub] = args;
  if (sub === "new") {
    let state: "fine" | "gone" | "unreadable" = "gone";
    try {
      state = (io.loadKeys ?? loadKeys)() ? "fine" : "gone";
    } catch (error) {
      if (!(error instanceof KeysProblem)) throw error;
      state = "unreadable";
      if (!args.includes("--force")) {
        console.error(error.message);
        process.exit(1);
        return;
      }
    }
    if (state === "fine" && !args.includes("--force")) {
      console.log("This computer's keys are fine. To replace them, run neuronpool keys rotate.");
      return;
    }
    (io.persistKeys ?? persistKeys)((io.generateKeys ?? generateHostKeys)());
    (io.forgetNextKeys ?? forgetNextKeys)();
    delete cfg.hostId;
    (io.save ?? saveConfig)(cfg);
    console.log("This computer has new keys. Start NeuronPool again and it is added as a new computer.");
    return;
  }
  if (sub !== "rotate") {
    process.exitCode = 1;
    console.error("usage: neuronpool keys rotate [--host-id <id>]\n       neuronpool keys new [--force]");
    return;
  }
  const hostId = flag(args, "--host-id") ?? cfg.hostId;
  if (!hostId) {
    console.error("We don't know this computer. Run neuronpool serve first, or pass --host-id.");
    process.exit(1);
    return;
  }
  const previous = (io.loadKeys ?? loadKeys)();
  if (!previous) {
    console.error("This computer has no keys. Run neuronpool login first.");
    process.exit(1);
    return;
  }
  const waiting = (io.nextKeys ?? loadNextKeys)();
  const next = waiting ?? (io.generateKeys ?? generateHostKeys)();
  if (!waiting) (io.saveNextKeys ?? saveNextKeys)(next);
  const handoverSig = Buffer.from(
    sign(previous.signPriv, hostKeyRotateMessage(hostId, next.signPub, next.sealPub)),
  ).toString("base64");
  try {
    const rotated = await client.rotateHostKeys({
      host_id: hostId,
      sign_pubkey: next.signPub,
      seal_pubkey: next.sealPub,
      handover_sig: handoverSig,
    });
    (io.persistKeys ?? persistKeys)(next);
    (io.forgetNextKeys ?? forgetNextKeys)();
    console.log("This computer has new keys.");
    console.log(`The old keys stop working on ${new Date(rotated.host.prev_key_valid_until).toLocaleString("en-US")}.`);
  } catch (err) {
    printCoordinatorFailure(err, keysRotateErrorCopy, keysRotateErrorCopy("rotate_failed"));
    process.exit(1);
  }
}

export async function scheduleCommand(
  args: string[],
  cfg: HostConfig,
  save: (cfg: HostConfig) => void = saveConfig,
): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "add": {
      const spec = rest.join(" ").trim();
      if (!spec) {
        console.error('usage: neuronpool schedule add "mon-fri 22:00-08:00"');
        process.exit(1);
        return;
      }
      try {
        parseWindow(spec);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
        return;
      }
      const windows = [...(cfg.schedule?.windows ?? [])];
      if (windows.includes(spec)) {
        console.log(`window already set: ${spec}`);
      } else {
        windows.push(spec);
        cfg.schedule = { ...cfg.schedule, windows };
        save(cfg);
        console.log(`Sharing hours added: ${spec}`);
      }
      printWindows(windows);
      return;
    }
    case "list": {
      const windows = cfg.schedule?.windows ?? [];
      if (windows.length === 0) {
        console.log("No sharing hours set. This computer shares at any time.");
        return;
      }
      printWindows(windows);
      return;
    }
    case "rm": {
      const target = rest.join(" ").trim();
      const windows = [...(cfg.schedule?.windows ?? [])];
      if (!target) {
        console.error("usage: neuronpool schedule rm <index|spec>");
        process.exit(1);
        return;
      }
      const idx = Number.parseInt(target, 10);
      let removed: string | undefined;
      if (String(idx) === target && idx >= 1 && idx <= windows.length) {
        removed = windows.splice(idx - 1, 1)[0];
      } else {
        const at = windows.indexOf(target);
        if (at >= 0) removed = windows.splice(at, 1)[0];
      }
      if (!removed) {
        console.error(`no such window: ${target}`);
        process.exit(1);
        return;
      }
      cfg.schedule = { ...cfg.schedule, windows };
      save(cfg);
      console.log(`Sharing hours removed: ${removed}`);
      if (windows.length === 0) console.log("No sharing hours set. This computer shares at any time.");
      else printWindows(windows);
      return;
    }
    default:
      process.exitCode = 1;
      console.error('usage: neuronpool schedule <add "mon-fri 22:00-08:00" | list | rm <index|spec>>');
  }
}

const AWAY_MINUTES = 5;
const AWAY_MINUTES_MOST = 24 * 60;

export async function awayCommand(
  args: string[],
  cfg: HostConfig,
  save: (cfg: HostConfig) => void = saveConfig,
  io: { idleSeconds?: number | null } = {},
): Promise<void> {
  const [sub, given] = args;
  const minutes = given === undefined ? AWAY_MINUTES : Number(given);
  if (args.length > 2 || (sub !== "on" && sub !== "off") || (sub === "off" && given !== undefined) || !Number.isInteger(minutes) || minutes < 1 || minutes > AWAY_MINUTES_MOST) {
    console.error("usage: neuronpool away on [minutes] | off");
    process.exitCode = 1;
    return;
  }
  const { pause_after_minutes: _before, ...rest } = cfg.idle ?? {};
  cfg.idle = sub === "on" ? { ...rest, pause_after_minutes: minutes } : rest;
  save(cfg);
  if (sub === "off") {
    console.log("Shares while you use this computer too.");
    return;
  }
  console.log(`Shares after ${minutes} ${minutes === 1 ? "minute" : "minutes"} without keyboard or mouse use. Turn off with: neuronpool away off`);
  const idle = io.idleSeconds === undefined ? await new IdleWatch().now({ ...cfg, schedule: undefined }) : io.idleSeconds;
  if (idle === null && !cfg.idle.assume_idle_when_unknown) console.log("This computer can't tell when you're away, so it won't share until you turn this off.");
}

function printWindows(windows: string[]): void {
  for (const [i, w] of windows.entries()) console.log(`${i + 1}. ${w}`);
}

export function pauseCommand(cfg: HostConfig, save: (cfg: HostConfig) => void = saveConfig): void {
  cfg.schedule = { windows: cfg.schedule?.windows ?? [], ...cfg.schedule, paused: true };
  save(cfg);
  console.log("Paused. This computer takes no new questions until you run neuronpool resume.");
}

export async function resumeCommand(
  cfg: HostConfig,
  save: (cfg: HostConfig) => void = saveConfig,
  io: { now?: Date; idleSeconds?: number | null } = {},
): Promise<void> {
  cfg.schedule = { windows: cfg.schedule?.windows ?? [], ...cfg.schedule, paused: false };
  save(cfg);
  console.log(resumedCopy(cfg, io.now ?? new Date(), io.idleSeconds === undefined ? await new IdleWatch().now(cfg) : io.idleSeconds));
}

export function resumedCopy(cfg: HostConfig, now: Date, idle: number | null): string {
  const { state } = gateFromConfig(cfg, now, idle);
  if (state === "active") return "This computer takes questions again.";
  if (state === "paused:schedule") {
    const next = nextTransition(now, cfg.schedule?.windows ?? []);
    return next ? `Resumed. Sharing hours start: ${dayAndTime(next, now)}.` : "Resumed. Outside sharing hours now.";
  }
  if (state === "paused:unknown_idle") return `Resumed. ${servingCopy(state)}`;
  const minutes = cfg.idle?.pause_after_minutes ?? 0;
  return `Resumed. Shares after ${minutes} ${minutes === 1 ? "minute" : "minutes"} without keyboard or mouse use.`;
}

export type ModelsCommandIo = {
  list?: (cfg: HostConfig) => Promise<ModelListRow[]>;
  pull?: (cfg: HostConfig, modelId: string) => Promise<PullResult>;
  rm?: (cfg: HostConfig, modelId: string) => Promise<void>;
  catalog?: CatalogEntry[];
  fetch?: typeof fetch;
  modelsDir?: string;
};

const MODELS_PULL_ERROR_COPY: Record<string, string> = {
  not_found: "that model is not on this server's list",
  unauthorized: "Sign in first. Run: neuronpool login",
  sha256_mismatch: "The download was damaged. Run neuronpool models pull again.",
  empty_body: "The download was empty. Run neuronpool models pull again.",
};

export function modelsPullErrorCopy(error: string): string {
  if (MODELS_PULL_ERROR_COPY[error]) return MODELS_PULL_ERROR_COPY[error];
  if (/^artifacts \d+$/.test(error)) return "couldn't fetch that model from the catalog";
  if (/^catalog \d+$/.test(error)) return "We couldn't load the list of models. Try again.";
  if (/^download \d+$/.test(error)) return "the model download failed";
  if (/\s/.test(error)) return error;
  return "could not pull that model";
}

function printModelsCommandError(err: unknown): void {
  if (err instanceof ModelInUseError) {
    console.error(err.message);
    return;
  }
  if (err instanceof ArtifactPullError) {
    console.error(modelsPullErrorCopy(err.message));
    return;
  }
  const code = coordinatorErrorCode(err);
  if (code) {
    console.error(modelsPullErrorCopy(code));
    return;
  }
  if (looksLikeNetworkError(err)) {
    console.error(unreachableCopy(err));
    return;
  }
  console.error(modelsPullErrorCopy("pull_failed"));
}

function printModelsListCatalogError(err: unknown): void {
  if (err instanceof ArtifactPullError) {
    console.error(modelsPullErrorCopy(err.message));
    return;
  }
  if (looksLikeNetworkError(err)) {
    console.error(unreachableCopy(err));
    return;
  }
  console.error("We couldn't load the list of models. Try again.");
}

export async function modelsCommand(
  args: string[],
  cfg: HostConfig,
  save: (cfg: HostConfig) => void = saveConfig,
  io: ModelsCommandIo = {},
): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "list": {
      if (io.list) {
        for (const line of formatModelList(await io.list(cfg))) console.log(line);
        return;
      }
      const listed = await listModels(cfg, { catalog: io.catalog, fetch: io.fetch, modelsDir: io.modelsDir });
      if (listed.rows.length === 0 && listed.catalogError !== undefined) {
        console.log("no models installed");
      } else {
        for (const line of formatModelList(listed.rows)) console.log(line);
      }
      if (listed.catalogError !== undefined) printModelsListCatalogError(listed.catalogError);
      return;
    }
    case "pull": {
      const modelId = rest[0];
      if (!modelId) {
        console.error("usage: neuronpool models pull <id> [--from <ollama name>]");
        process.exit(1);
        return;
      }
      try {
        const from = flag(rest, "--from");
        const room = from ? undefined : memoryForModels(await detectHardware());
        const result = await (io.pull ? io.pull(cfg, modelId) : pull(cfg, modelId, { ollamaTag: from, room }));
        save(cfg);
        console.log(`pulled ${result.modelId} (${formatBytes(result.size)}) ${result.path}`);
      } catch (err) {
        printModelsCommandError(err);
        process.exit(1);
      }
      return;
    }
    case "rm": {
      const modelId = rest[0];
      if (!modelId) {
        console.error("usage: neuronpool models rm <id>");
        process.exit(1);
        return;
      }
      try {
        await (io.rm ? io.rm(cfg, modelId) : rm(cfg, modelId));
      } catch (err) {
        printModelsCommandError(err);
        process.exit(1);
        return;
      }
      save(cfg);
      console.log(`removed ${modelId}`);
      return;
    }
    default:
      process.exitCode = 1;
      console.error("See this computer's models with: neuronpool models\nAdd one with: neuronpool get <name>\nRemove one with: neuronpool remove <name>");
  }
}

const LIBRARY_ERROR_COPY: Record<string, string> = {
  unauthorized: "Sign in first. Run: neuronpool login",
  unknown_host: "We don't know this computer. Run neuronpool serve first.",
  host_needs_update: "This computer runs its own engine. Add the model there, or start neuronpool serve without NEURONPOOL_RUNNER.",
  too_big: "This computer doesn't have enough memory for that model. Choose a smaller one.",
  too_many_models: "This computer has as many models as it can list. Remove one first.",
  needs_permission: "That model needs permission from its maker. Choose another one.",
  no_files: "That model has no version this app can run.",
  unknown_model: "We couldn't find that model.",
  offline: "This server works without internet, so it has no model search. Share the models Ollama already has: NEURONPOOL_RUNNER=ollama neuronpool serve",
  unreachable: "We couldn't reach the model directory. Try again.",
  rate_limited: "Too many requests. Wait a minute.",
};

export function libraryErrorCopy(error: string): string {
  return LIBRARY_ERROR_COPY[error] ?? "That didn't work. Try again.";
}

export type LibraryClient = Pick<NeuronpoolClient, "findModels" | "heldModels" | "addModel" | "removeModel">;

const STATE_COPY: Record<string, string> = { waiting: "Waiting for this computer", downloading: "Downloading", making: "Making this version", starting: "Starting", ready: "Ready", failed: "Didn't work" };

export async function getCommand(args: string[], cfg: HostConfig, client: LibraryClient, introduce?: () => Promise<void>): Promise<void> {
  const words = args.filter((arg) => !arg.startsWith("--") && arg !== flag(args, "--kind") && arg !== flag(args, "--version")).join(" ");
  if (!words) {
    console.error("Say which model, such as: neuronpool get qwen3.5 2b");
    process.exit(1);
    return;
  }
  try {
    if (!cfg.hostId && cfg.hostToken) await introduce?.();
    if (!cfg.hostId) {
      console.error(libraryErrorCopy(cfg.hostToken ? "unknown_host" : "unauthorized"));
      process.exit(1);
      return;
    }
    const found = await client.findModels(words, flag(args, "--kind") ?? "chat");
    const first = found.find((model) => model.id === words.toLowerCase() || model.repo.toLowerCase() === words.toLowerCase()) ?? found[0];
    if (!first) {
      console.log(`No models match "${words}".`);
      process.exit(1);
      return;
    }
    const added = await client.addModel(cfg.hostId, { repo: first.repo, id: first.id, quant: flag(args, "--version") });
    console.log(`Adding ${added.name} (${formatBytes(added.size)}). It downloads while neuronpool serve runs.`);
    console.log(`Use it in an app with the model name ${added.id}`);
  } catch (err) {
    printCoordinatorFailure(err, libraryErrorCopy, libraryErrorCopy("failed"));
    process.exit(1);
  }
}

export async function removeCommand(args: string[], cfg: HostConfig, client: LibraryClient): Promise<void> {
  const wanted = args.join(" ").trim().toLowerCase();
  if (!wanted || !cfg.hostId) {
    console.error(wanted ? libraryErrorCopy("unknown_host") : "Say which model, such as: neuronpool remove qwen/qwen3.5-2b");
    process.exit(1);
    return;
  }
  try {
    const held = (await client.heldModels()).filter((model) => model.computer.id === cfg.hostId);
    const words = wanted.split(/\s+/);
    const close = held.filter((model) => words.every((word) => model.id.includes(word) || model.name.toLowerCase().includes(word)));
    const match = held.find((model) => model.id === wanted) ?? held.find((model) => model.id.endsWith(`/${wanted}`) || model.name.toLowerCase() === wanted) ?? (close.length === 1 ? close[0] : undefined);
    if (!match && close.length > 1) {
      console.log(`${close.length} models match "${wanted}". Name one:`);
      for (const model of close) console.log(`  neuronpool remove ${model.id}`);
      process.exit(1);
      return;
    }
    if (!match) {
      console.log("This computer doesn't have that model.");
      process.exit(1);
      return;
    }
    await client.removeModel(cfg.hostId, match.id);
    console.log(`Removed ${match.name}.`);
  } catch (err) {
    printCoordinatorFailure(err, libraryErrorCopy, libraryErrorCopy("failed"));
    process.exit(1);
  }
}

export async function heldCommand(cfg: HostConfig, client: LibraryClient): Promise<void> {
  try {
    const held = (await client.heldModels()).filter((model) => model.computer.id === cfg.hostId);
    if (held.length === 0) console.log("No models on this computer. Add one with: neuronpool get <name>");
    for (const model of held) {
      const share = (model.state === "downloading" || model.state === "making") && model.size > 0 ? ` ${Math.floor((model.done / model.size) * 100)}%` : "";
      console.log(`${model.id}  ${formatBytes(model.size)}  ${STATE_COPY[model.state] ?? model.state}${share}`);
    }
  } catch (err) {
    printCoordinatorFailure(err, libraryErrorCopy, libraryErrorCopy("failed"));
    process.exit(1);
  }
}

export type EarningsClient = {
  getBalance(): Promise<HostBalance>;
  getHostEarnings(since?: number, limit?: number): Promise<HostEarningsResponse>;
};

export type EarningsView = {
  released_microusd: number;
  held_microusd: number;
  total_microusd: number;
  credits_microusd: number;
  holdback_ms: number;
  served: HostEarningsResponse;
};

const JOB_STATUS_COPY: Record<string, string> = {
  queued: "Queued",
  leased: "Leased",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  expired: "Expired",
};

export function jobStatusCopy(status: string): string {
  return JOB_STATUS_COPY[status] ?? status;
}

export function earningsView(balance: HostBalance, served: HostEarningsResponse): EarningsView {
  const released = balance.host_earnings_microusd;
  const held = balance.host_held_microusd ?? 0;
  return {
    released_microusd: released,
    held_microusd: held,
    total_microusd: released + held,
    credits_microusd: balance.credits_microusd,
    holdback_ms: EARNINGS_HOLDBACK_MS,
    served,
  };
}

function earnedUsd(microusd: number): string {
  return microusd > 0 && microusd < 10_000 ? "<$0.01" : formatUsd(microusd);
}

export function formatEarningsTable(view: EarningsView, site?: string): string[] {
  const labelW = 8;
  const t = view.served.totals;
  const lines = [
    `${"total".padEnd(labelW)}  ${earnedUsd(view.total_microusd)}`,
    `${"released".padEnd(labelW)}  ${earnedUsd(view.released_microusd)}`,
    `${"held".padEnd(labelW)}  ${earnedUsd(view.held_microusd)}  (7-day holdback)`,
    ...(site && view.released_microusd > 0 ? [`cash out  ${new URL("/dashboard/earnings", site).href}`] : []),
    "",
    `last 7 days  served ${t.jobs} job${t.jobs === 1 ? "" : "s"}  ${t.total_tokens} tokens  earned ${earnedUsd(t.earned_microusd)}`,
    "",
    "recently served",
  ];
  const jobs = view.served.jobs;
  if (jobs.length === 0) {
    lines.push("  (none)");
    return lines;
  }
  const idW = Math.max(2, ...jobs.map((j) => j.id.length));
  const modelW = Math.max(5, ...jobs.map((j) => j.model.length));
  for (const job of jobs) {
    const pay = job.pool ? "pool (free)" : earnedUsd(job.earned_microusd);
    lines.push(
      `${job.id.padEnd(idW)}  ${job.model.padEnd(modelW)}  ${String(job.total_tokens).padStart(6)} tokens  ${pay.padEnd(11)}  ${localTime(job.completed_at)}`,
    );
  }
  return lines;
}

export async function earningsCommand(
  args: string[],
  cfg: HostConfig,
  client: EarningsClient,
  now: () => number = Date.now,
): Promise<void> {
  try {
    const since = now() - EARNINGS_HOLDBACK_MS;
    const [balance, served] = await Promise.all([client.getBalance(), client.getHostEarnings(since, 10)]);
    const view = earningsView(balance, served);
    if (args.includes("--json")) {
      console.log(JSON.stringify(view, null, 2));
      return;
    }
    for (const line of formatEarningsTable(view, cfg.apiUrl)) console.log(line);
  } catch (err) {
    printCoordinatorFailure(err, earningsErrorCopy, earningsErrorCopy("earnings_failed"));
    process.exit(1);
  }
}

export type StatusHost = {
  paused?: boolean;
  id: string;
  hostname: string;
  name?: string | null;
  os: string;
  runner: string;
  online: boolean;
  revoked_at?: number | null;
  last_heartbeat_at?: number | null;
  max_concurrency?: number | null;
  models?: string[];
  arch?: string | null;
  hardware?: {
    arch?: string | null;
    gpus?: Array<{ model?: string; vram_gb?: number }>;
  } | null;
  reputation?: number;
  probation?: number;
  quarantined?: number;
  sell_idle?: number;
  unverifiable?: number;
};

export type StatusClient = {
  health(): Promise<{ ok: boolean }>;
  hosts(): Promise<{ account?: { email: string } | null; hosts: StatusHost[] }>;
};

export const localTime = (at: number): string => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function lastSeenCopy(at: number | null | undefined): string {
  return at == null ? "never" : localTime(at);
}

function hostStatusLabel(host: StatusHost): string {
  if (host.revoked_at != null) return "revoked";
  return !host.online ? "offline" : host.paused ? "paused" : "online";
}

export function formatStatusTable(health: { ok: boolean }, hosts: StatusHost[]): string[] {
  const lines = [`api    ${health.ok ? "ok" : "down"}`, `hosts  ${hosts.length}`];
  if (hosts.length === 0) {
    lines.push("No computers. Add this one with: neuronpool serve");
    return lines;
  }
  const nameW = Math.max(1, ...hosts.map((h) => (h.name || h.hostname).length));
  for (const host of hosts) {
    const label = hostStatusLabel(host);
    const cap = host.max_concurrency != null ? `  job cap ${host.max_concurrency}` : "";
    const models = hostModelsCopy(host.models);
    const hardware = hostHardwareCopy(host);
    const reputation = hostReputationCopy(host);
    const selling = hostPublicCopy(host);
    const when =
      label === "revoked" ? localTime(host.revoked_at as number) : lastSeenCopy(host.last_heartbeat_at);
    const whenLabel = label === "revoked" ? when : `last seen ${when}`;
    lines.push(
      `${(host.name || host.hostname).padEnd(nameW)}  ${host.os} · ${host.runner}  ${label}${cap}${models}${hardware}${reputation}${selling}  ${whenLabel}`,
    );
  }
  return lines;
}

export async function statusCommand(args: string[], client: StatusClient): Promise<void> {
  try {
    const health = await client.health();
    const { hosts, account } = await client.hosts();
    if (args.includes("--json")) {
      console.log(JSON.stringify({ health, hosts, ...(account ? { account } : {}) }, null, 2));
      return;
    }
    if (account) console.log(`Signed in as ${account.email}`);
    for (const line of formatStatusTable(health, hosts)) console.log(line);
  } catch (err) {
    printCoordinatorFailure(err, statusErrorCopy, statusErrorCopy("status_failed"));
    process.exit(1);
  }
}

export type UpdateRunner = (
  cfg: HostConfig,
  opts: { onDemand?: boolean; check?: boolean },
) => Promise<UpdateOutcome>;

const UPDATE_SKIP_COPY: Record<string, (version?: string) => string> = {
  opt_out: () => "skipped: automatic updates are off. Install one with: neuronpool update",
  pinned: (version) =>
    version
      ? `skipped: pinned; ${version} is available. Run neuronpool update --unpin to get new versions`
      : "skipped: pinned. Run neuronpool update --unpin to get new versions",
  up_to_date: (version) => (version ? `up to date (${version})` : "up to date"),
  not_in_cohort: (version) =>
    version
      ? `Up to date. Version ${version} reaches this computer soon.`
      : "Up to date. A newer version reaches this computer soon.",
  no_payload: (version) => (version ? `skipped: ${version} has no download for this kind of computer` : "skipped: no download for this kind of computer"),
};

const UPDATE_VERIFY_COPY: Record<VerifyFailure, string> = {
  sha256_mismatch: "the download did not match the signed hash",
  manifest_signature: "the release manifest signature did not verify",
  manifest_platform_mismatch: "the manifest does not list this platform hash",
  revoked: "this release hash has been revoked",
  cosign_identity: "the cosign identity did not match the pinned publisher",
  cosign_missing: "this computer has no cosign program to check it with",
  rekor: "the Rekor transparency log did not attest this hash",
};

const UPDATE_BLOCKED_COPY: Record<Extract<UpdateOutcome, { status: "cannot_update" }>["reason"], (version: string) => string> = {
  from_source: (version) => `Version ${version} is out. This copy runs from source, so update it with git pull.`,
  no_key: (version) => `Version ${version} is out. This copy can't check updates, so install it again with the line on the Computers page.`,
  no_cosign: (version) => `Version ${version} is out. Checking it needs the cosign program. Install cosign, then run neuronpool update again.`,
};

const UPDATE_VERIFY_DETAIL_COPY: Record<string, string> = {
  unparseable_manifest: "the manifest could not be parsed",
  unrecorded: "no Rekor UUID was recorded",
  not_found: "no Rekor entry was found",
  hash_mismatch: "the Rekor entry hash did not match",
};

function updateSkipCopy(reason: string, version?: string): string {
  const mapped = UPDATE_SKIP_COPY[reason];
  if (mapped) return mapped(version);
  return version ? `up to date (${version})` : "up to date";
}

function updateVerifyDetailCopy(detail?: string): string | undefined {
  if (!detail) return undefined;
  if (UPDATE_VERIFY_DETAIL_COPY[detail]) return UPDATE_VERIFY_DETAIL_COPY[detail];
  if (/\s/.test(detail)) return detail;
  return undefined;
}

function updateErrorCopy(message: string): string {
  if (looksLikeNetworkError(new Error(message))) return "couldn't reach NeuronPool";
  if (/^releases\/latest \d+$/.test(message)) return "couldn't fetch the latest release";
  if (/^download \d+$/.test(message)) return "the release download failed";
  if (/\s/.test(message)) return message;
  return "try again later";
}

export function formatUpdateOutcome(outcome: UpdateOutcome, restarts = true): string {
  switch (outcome.status) {
    case "updated":
      return restarts ? `Updated to ${outcome.version}. Starting it again.` : `Updated to ${outcome.version}. Stop neuronpool serve and start it again to use it.`;
    case "would_update":
      return `update available: ${outcome.version} (run without --check to install)`;
    case "no_release":
      return `No newer version. This is ${AGENT_VERSION}.`;
    case "cannot_update":
      return UPDATE_BLOCKED_COPY[outcome.reason](outcome.version);
    case "skipped":
      return updateSkipCopy(outcome.reason, outcome.version);
    case "verify_failed": {
      const reason = UPDATE_VERIFY_COPY[outcome.reason] ?? "the release could not be verified";
      const detail = updateVerifyDetailCopy(outcome.detail);
      return `Version ${outcome.version} did not pass its safety check, so it was not installed (${reason}${detail ? `: ${detail}` : ""}).`;
    }
    case "error":
      return `update check failed: ${updateErrorCopy(outcome.message)}`;
  }
}

export type ServeRun = (cfg: HostConfig, opts: { verifier?: boolean }) => Promise<void>;

export async function serveCommand(
  cfg: HostConfig,
  opts: { verifier?: boolean } = {},
  run: ServeRun = (c, o) => serve(c, undefined, process.platform, o),
): Promise<void> {
  try {
    await run(cfg, opts);
  } catch (err) {
    if (err instanceof Error && err.message === RUNNER_UNAVAILABLE) console.error(engineAwayCopy());
    else printCoordinatorFailure(err, serveErrorCopy, serveErrorCopy("register_failed"));
    process.exit(1);
  }
}

export async function updateCommand(
  args: string[],
  cfg: HostConfig,
  run: UpdateRunner,
  save: (cfg: HostConfig) => void = saveConfig,
): Promise<void> {
  const pin = flag(args, "--pin");
  if (pin) {
    cfg.pinnedVersion = pin;
    save(cfg);
    console.log(`Pinned to ${pin}. This computer stays on that version until you run neuronpool update --unpin.`);
    return;
  }
  if (args.includes("--unpin")) {
    cfg.pinnedVersion = undefined;
    save(cfg);
    console.log("Unpinned. This computer gets new versions again.");
    return;
  }
  const check = args.includes("--check");
  const outcome = await run(cfg, { onDemand: true, check });
  const failed = ["error", "verify_failed", "cannot_update"].includes(outcome.status);
  (failed ? console.error : console.log)(formatUpdateOutcome(outcome, isServiceInstalled()));
  if (failed) process.exitCode = 1;
}

const OPTIONS: Record<string, { alone?: string[]; valued?: string[] }> = {
  login: { alone: ["--no-browser"], valued: ["--api", "--token"] },
  status: { alone: ["--json"] },
  pool: { valued: ["--code"] },
  get: { valued: ["--version", "--kind"] },
  models: { valued: ["--from"] },
  earnings: { alone: ["--json"] },
  keys: { alone: ["--force"], valued: ["--host-id"] },
  serve: { alone: ["--verifier"] },
  update: { alone: ["--check", "--unpin"], valued: ["--pin"] },
};
const NO_WORDS = new Set(["status", "doctor", "earnings", "pause", "resume", "serve", "update", "install-service", "uninstall-service", "logout", "version"]);

export function optionProblem(cmd: string, args: string[]): string | null {
  const known = OPTIONS[cmd] ?? {};
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (known.alone?.includes(arg)) continue;
    if (known.valued?.includes(arg)) {
      const value = args[at + 1];
      if (value === undefined || value.startsWith("--")) return `${arg} needs a value.`;
      at += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) return `Unknown option ${arg}.`;
    if (NO_WORDS.has(cmd)) return `Unknown word ${arg}.`;
  }
  return null;
}

function startingCopy(file: string): string[] {
  if (process.platform !== "linux") return [enableHint(process.platform, file)];
  try {
    return startsWithComputerCopy(startsWithComputer());
  } catch {
    return [enableHint(process.platform, file)];
  }
}

export function printable(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

function printOnlyText(): void {
  for (const kind of ["log", "error", "warn"] as const) {
    const print = console[kind].bind(console);
    console[kind] = (...parts: unknown[]) => print(...parts.map((part) => (typeof part === "string" ? printable(part) : part)));
  }
}

async function heldLine(cfg: HostConfig): Promise<string | null> {
  if (!cfg.hostToken || !cfg.hostId || !managesModels()) return null;
  try {
    const held = (await new NeuronpoolClient(cfg).heldModels()).filter((model) => model.computer.id === cfg.hostId);
    return held.length === 0 ? "models: none added. Add one with: neuronpool get <name>" : `models: ${held.map((model) => `${model.name} (${STATE_COPY[model.state] ?? model.state})`).join(", ")}`;
  } catch {
    return null;
  }
}

export function openSettings(cmd: string | undefined): HostConfig | null {
  try {
    return loadConfig();
  } catch (error) {
    if (!(error instanceof DamagedSettingsError)) throw error;
    if (cmd !== "login") {
      console.error(error.message);
      process.exitCode = 1;
      return null;
    }
    console.error(`The settings file was damaged. It is kept as ${setAsideDamagedSettings()}`);
    return loadConfig();
  }
}

export function logoutCommand(cfg: HostConfig, save: (cfg: HostConfig) => void = saveConfig, env: NodeJS.ProcessEnv = process.env): void {
  if (env.NEURONPOOL_HOST_TOKEN) {
    console.error("This computer signs in with NEURONPOOL_HOST_TOKEN. Clear that setting to sign out.");
    process.exitCode = 1;
    return;
  }
  if (!cfg.hostToken) {
    console.log("This computer is not signed in.");
    return;
  }
  delete cfg.hostToken;
  delete cfg.hostId;
  delete cfg.freshSignIn;
  save(cfg);
  console.log(`Signed out. Stop neuronpool serve if it still runs here, and remove this computer at ${cfg.apiUrl}/dashboard/machines`);
}

async function main() {
  printOnlyText();
  applyAntiDebugGuard();
  reachThisComputerDirectly();
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === undefined || ["help", "--help", "-h"].includes(cmd) || rest.some((arg) => arg === "--help" || arg === "-h")) {
    console.log(helpText(savedServer() ?? APP_URL));
    return;
  }
  if (["version", "--version", "-v"].includes(cmd)) {
    console.log(versionLine());
    return;
  }
  const mistake = optionProblem(cmd, rest);
  if (mistake) {
    console.error(`${mistake} See the commands with: neuronpool help`);
    process.exitCode = 1;
    return;
  }
  if (cmd === "serve") leaveRoamingProfile();
  const signedInServer = serverBehindStaleService(process.env.NEURONPOOL_API_URL, savedServer());
  if (signedInServer) {
    process.env.NEURONPOOL_API_URL = signedInServer;
    if (process.platform !== "win32") {
      try {
        installService();
      } catch {}
    }
  }
  const cfg = openSettings(cmd);
  if (!cfg) return;
  const elsewhere = keyForAnotherServer(cmd, process.env, savedServer(), Boolean(cfg.hostToken));
  if (elsewhere) {
    console.error(elsewhere);
    process.exitCode = 1;
    return;
  }
  if (!process.env.NEURONPOOL_MODELS && cfg.models?.length) {
    process.env.NEURONPOOL_MODELS = cfg.models.join(",");
  }
  if (!process.env.NEURONPOOL_MODEL_NAMES && cfg.engineNames) process.env.NEURONPOOL_MODEL_NAMES = engineNamesText(cfg.engineNames);
  installCrashReporter(cfg);
  switch (cmd) {
    case "login": {
      await loginCommand(rest, cfg);
      return;
    }
    case "logout": {
      logoutCommand(cfg);
      return;
    }
    case "uninstall-service": {
      uninstallService();
      console.log("NeuronPool no longer starts by itself. A copy that is running keeps going until you stop it.");
      return;
    }
    case "status": {
      await statusCommand(rest, new NeuronpoolClient(cfg));
      return;
    }
    case "doctor": {
      const result = await doctor(cfg, process.platform, { held: await heldLine(cfg) });
      for (const line of result.lines) console.log(line);
      try {
        const recs = await fetchHostRecommendations(cfg);
        for (const line of formatRecommendationsHint(recs)) console.log(line);
      } catch {
        console.log("note: model recommendations unavailable");
      }
      process.exit(result.ok ? 0 : 1);
    }
    case "pool": {
      await poolCommand(rest, cfg, new NeuronpoolClient(cfg));
      return;
    }
    case "coordinator": {
      coordinatorCommand(rest, cfg);
      return;
    }
    case "away": {
      await awayCommand(rest, cfg);
      return;
    }
    case "schedule": {
      await scheduleCommand(rest, cfg);
      return;
    }
    case "get": {
      const client = new NeuronpoolClient(cfg);
      await getCommand(rest, cfg, client, managesModels() ? () => introduceComputer(cfg, client) : undefined);
      return;
    }
    case "remove": {
      await removeCommand(rest, cfg, new NeuronpoolClient(cfg));
      return;
    }
    case "models": {
      const [does, ...words] = rest;
      const client = new NeuronpoolClient(cfg);
      if (does === undefined || (managesModels() && does === "list")) await heldCommand(cfg, client);
      else if (managesModels() && does === "pull") await getCommand(words, cfg, client, () => introduceComputer(cfg, client));
      else if (managesModels() && does === "rm") await removeCommand(words, cfg, client);
      else await modelsCommand(rest, cfg);
      return;
    }
    case "earnings": {
      await earningsCommand(rest, cfg, new NeuronpoolClient(cfg));
      return;
    }
    case "keys": {
      await keysCommand(rest, cfg, new NeuronpoolClient(cfg));
      return;
    }
    case "pause": {
      pauseCommand(cfg);
      return;
    }
    case "resume": {
      await resumeCommand(cfg);
      return;
    }
    case "serve": {
      await serveCommand(cfg, { verifier: rest.includes("--verifier") });
      return;
    }
    case "update": {
      await updateCommand(rest, cfg, (c, opts) => runUpdate(c, defaultUpdateIo(), opts));
      return;
    }
    case "telemetry": {
      telemetryCommand(rest, cfg, saveConfig);
      return;
    }
    case "install-service": {
      try {
        rememberServer(cfg.apiUrl);
        const file = installService();
        console.log(`Saved ${file}`);
        for (const line of startingCopy(file)) console.log(line);
      } catch (err) {
        console.error(`NeuronPool couldn't be set to start when you sign in. Start it yourself with: neuronpool serve`);
        console.error(String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 300));
        process.exitCode = 1;
      }
      return;
    }
    default:
      console.error(`neuronpool: unknown command '${cmd}'`);
      process.exitCode = 1;
      console.log(helpText(cfg.apiUrl));
  }
}

export function helpText(apiUrl: string): string {
  return `NeuronPool: share this computer with your pool

Start here:
  login                           sign in and add this computer
  pool join <code>                join a pool and share this computer in it
  serve                           start answering questions
  get <name>                      find a model and add it to this computer

Day to day:
  status [--json]                 show your computers
  pause                           stop taking questions
  resume                          start taking questions again
  schedule add "mon-fri 22:00-08:00"  share only during these hours (local time)
  schedule list                   show your sharing hours
  schedule rm <index|spec>        remove sharing hours
  away on [minutes] | off         share only while nobody uses this computer
  earnings [--json]               show what you earned in the last 7 days
  pool status                     show your pool and its computers
  pool leave                      take this computer out of the pool

Models:
  models                          show the models on this computer
  get <name> [--version Q4_K_M]   add a model, such as: get qwen3.5 2b
  get <name> --kind speech        add a speech, transcribe, image or video model
  remove <name>                   remove a model

Help and upkeep:
  doctor                          check that everything works
  update [--check] [--pin <v>]    install the newest version (--unpin follows new versions again)
  install-service                 start NeuronPool when this computer starts
  uninstall-service               stop starting it by itself
  telemetry on|off|show           share crash reports and speed stats (off by default)
  keys rotate [--host-id <id>]    replace this computer's security keys
  keys new [--force]              make new keys when the old ones are lost
  coordinator switch <url>        use a NeuronPool server you run yourself
  logout                          sign this computer out
  version                         show the version

More options:
  login --no-browser              print the sign-in link instead of opening it
  login --token ht-neuronpool-...  sign in with a token you already have
  login --api <url>               sign in to another server
  serve --verifier                also check other computers' answers

Server: ${apiUrl}
`;
}

export type DeviceCodeResponse = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

export type DeviceLoginClient = {
  requestDeviceCode(): Promise<DeviceCodeResponse>;
  pollDeviceToken(deviceCode: string): Promise<{ access_token?: string; account?: string; error?: string }>;
};

export type LoginIo = {
  save?: (cfg: HostConfig) => void;
  client?: DeviceLoginClient;
  openBrowser?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
  createKeys?: () => { signPub: string };
  hosts?: (cfg: HostConfig) => Promise<{ account?: { email: string } | null }>;
  now?: () => number;
  machine?: () => string | null;
};

export function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  if (!URL.canParse(url)) return false;
  const page = new URL(url);
  if (page.protocol !== "https:" && page.protocol !== "http:") return false;
  try {
    const child =
      platform === "darwin"
        ? spawn("open", [page.href], { detached: true, stdio: "ignore" })
        : platform === "win32"
          ? spawn("rundll32", ["url.dll,FileProtocolHandler", page.href], { detached: true, stdio: "ignore" })
          : spawn("xdg-open", [page.href], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEVICE_LOGIN_ERROR_COPY: Record<string, string> = {
  expired_token: "That code has expired. Run neuronpool login again.",
  rate_limited: "Too many tries. Wait a minute, then run neuronpool login again.",
  invalid_grant: "That code is not valid. Run neuronpool login again.",
  invalid_request: "That didn't work. Run neuronpool login again.",
  unsupported_grant_type: "That didn't work. Run neuronpool login again.",
  access_denied: "The request was turned down in the browser. Run neuronpool login to try again.",
};

export function deviceLoginErrorCopy(error: string): string {
  return DEVICE_LOGIN_ERROR_COPY[error] ?? "We couldn't sign you in. Run neuronpool login again.";
}

function persistHostToken(cfg: HostConfig, token: string, io: LoginIo): { signPub: string } {
  cfg.hostToken = token;
  cfg.freshSignIn = true;
  const here = inContainer() ? null : (io.machine ?? machineMark)();
  if (cameFromElsewhere(cfg, here)) delete cfg.hostId;
  if (here) cfg.machine = here;
  (io.save ?? saveConfig)(cfg);
  const keys = (io.createKeys ?? loadOrCreateKeys)();
  return keys;
}

const DEVICE_CODE_TRIES = 30;
const DEVICE_CODE_WAIT_MS = 10_000;

const FRESH_CODES = 3;

async function deviceLogin(cfg: HostConfig, io: LoginIo, opts: { browser: boolean; renewed?: number } = { browser: true }): Promise<void> {
  const renewed = opts.renewed ?? 0;
  const client = io.client ?? new NeuronpoolClient(cfg);
  const pause = io.sleep ?? sleepMs;
  let issued: DeviceCodeResponse | null = null;
  for (let tries = 1; issued === null; tries += 1) {
    try {
      issued = await client.requestDeviceCode();
    } catch (err) {
      if (tries < DEVICE_CODE_TRIES && String((err as Error)?.message ?? "").includes("rate_limited")) {
        await pause(DEVICE_CODE_WAIT_MS);
        continue;
      }
      printCoordinatorFailure(err, deviceLoginErrorCopy, deviceLoginErrorCopy("login_failed"));
      process.exit(1);
      return;
    }
  }
  const url = issued.verification_uri_complete || `${issued.verification_uri}?user_code=${issued.user_code}`;
  console.log(`Open this page and approve this computer:`);
  console.log(`  ${url}`);
  console.log(`Check that the page shows this code: ${issued.user_code}`);
  if (opts.browser) (io.openBrowser ?? openBrowser)(url);
  const codeMinutes = Math.max(1, Math.round((issued.expires_in ?? 900) / 60));
  console.log(`Waiting for you to approve. The code works for ${codeMinutes} ${codeMinutes === 1 ? "minute" : "minutes"}.`);

  const sleep = io.sleep ?? sleepMs;
  const now = io.now ?? Date.now;
  const started = now();
  let intervalMs = Math.max(0, (issued.interval ?? 5) * 1000);
  const deadline = started + Math.max(1, issued.expires_in ?? 900) * 1000;

  const lifeMs = deadline - started;
  let waitedMs = 0;
  let last = false;
  let said = false;
  while (!last) {
    last = now() + intervalMs >= deadline || waitedMs + Math.max(1_000, intervalMs) >= lifeMs;
    await sleep(intervalMs);
    waitedMs += Math.max(1_000, intervalMs);
    let polled: { access_token?: string; account?: string; error?: string };
    try {
      polled = await client.pollDeviceToken(issued.device_code);
    } catch (err) {
      if (err instanceof ServerMoved) {
        console.error(err.message);
        process.exit(1);
        return;
      }
      polled = { error: "server_busy" };
    }
    if (polled.access_token) {
      if (!isHostToken(polled.access_token)) {
        console.error("The server sent an answer this app can't use. Update it with: neuronpool update");
        process.exit(1);
        return;
      }
      persistHostToken(cfg, polled.access_token, io);
      console.log(signedInCopy(cfg.apiUrl, polled.account));
      return;
    }
    if (polled.error === "server_busy") {
      if (!said) console.log("The server isn't answering. Still waiting...");
      said = true;
      continue;
    }
    if (polled.error === "slow_down" || polled.error === "rate_limited") {
      intervalMs = Math.min(intervalMs + 5_000, 30_000);
      continue;
    }
    if (polled.error === "authorization_pending") continue;
    if (polled.error === "expired_token") break;
    if (polled.error) {
      console.error(deviceLoginErrorCopy(polled.error));
      process.exit(1);
      return;
    }
  }
  if (renewed < FRESH_CODES) {
    console.log("That code has expired. Here is a new one.");
    return deviceLogin(cfg, io, { browser: false, renewed: renewed + 1 });
  }
  console.error("That code has expired. Run neuronpool login again.");
  process.exit(1);
}

const signedInCopy = (server: string, account?: string): string => `Signed in to ${new URL(server).host}${account ? ` as ${account}` : ""}.${process.env.NEURONPOOL_INSTALLER ? "" : " Start sharing with: neuronpool serve"}`;

export async function loginCommand(args: string[], cfg: HostConfig, io: LoginIo = {}): Promise<void> {
  const asked = flag(args, "--api") ?? process.env.NEURONPOOL_API_URL ?? cfg.apiUrl ?? APP_URL;
  const server = serverAddress(asked);
  if (!server) {
    console.error(`"${asked}" isn't a server address. Write it like https://neuronpool.org or http://192.168.1.20:8787.`);
    process.exit(1);
    return;
  }
  useServer(cfg, server);
  const pasted = flag(args, "--token") ?? (args[0] && !args[0].startsWith("--") ? args[0] : undefined);
  if (pasted) {
    if (!isHostToken(pasted)) {
      console.error("usage: neuronpool login --token ht-neuronpool-...");
      process.exit(1);
      return;
    }
    let account: string | undefined;
    try {
      account = (await (io.hosts ?? ((next) => new NeuronpoolClient(next).hosts()))({ ...cfg, hostToken: pasted })).account?.email;
    } catch (err) {
      if (coordinatorErrorCode(err) === "unauthorized") {
        console.error(`${new URL(cfg.apiUrl).host} doesn't know that sign-in key. Create one on ${cfg.apiUrl}/dashboard/machines, or run: neuronpool login`);
        process.exit(1);
        return;
      }
      persistHostToken(cfg, pasted, io);
      console.log(`Saved the sign-in key. ${unreachableCopy(undefined, cfg.apiUrl)}`);
      return;
    }
    persistHostToken(cfg, pasted, io);
    console.log(signedInCopy(cfg.apiUrl, account));
    return;
  }
  await deviceLogin(cfg, io, { browser: !args.includes("--no-browser") && !process.env.NEURONPOOL_NO_BROWSER });
}

export function formatRecommendationsHint(
  recs: Array<{ model: string; unmet: number; min_ram_gb: number | null }>,
): string[] {
  if (recs.length === 0) return ["No model in short supply fits this computer."];
  return recs.map((r) => {
    const demand = `${r.unmet} request${r.unmet === 1 ? "" : "s"} not served`;
    const ram = r.min_ram_gb == null ? "" : `, min ${r.min_ram_gb} GB RAM`;
    return `recommend: ${r.model} (${demand}${ram})`;
  });
}

export async function fetchHostRecommendations(
  cfg: HostConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<Array<{ model: string; unmet: number; min_ram_gb: number | null; score: number }>> {
  if (!cfg.hostToken) return [];
  const qs = cfg.hostId ? `?host_id=${encodeURIComponent(cfg.hostId)}` : "";
  const res = await fetchImpl(`${cfg.apiUrl}/v1/host/recommendations${qs}`, {
    headers: { Authorization: `Bearer ${cfg.hostToken}` },
  });
  if (!res.ok) throw new Error(`recommendations ${res.status}`);
  const body = (await res.json()) as {
    recommendations?: Array<{ model: string; unmet: number; min_ram_gb: number | null; score: number }>;
  };
  return body.recommendations ?? [];
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function crashCopy(error: unknown, dir: string = configDir()): string {
  if (error instanceof KeysProblem) return error.message;
  const { code, path: at, message } = (error ?? {}) as { code?: string; path?: string; message?: string };
  if (code === "ENOSPC") return "This computer's disk is full. Free some space, then try again.";
  if (["EROFS", "EACCES", "EPERM"].includes(code ?? "")) return `NeuronPool can't write to ${at ?? dir}. Allow it, or set NEURONPOOL_CONFIG_DIR to another folder.`;
  if (looksLikeNetworkError(error)) return unreachableCopy(error);
  return message ?? String(error);
}

if (!process.env.VITEST) {
  main().catch((err) => {
    console.error(crashCopy(err));
    process.exit(1);
  });
}
