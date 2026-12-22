#!/usr/bin/env npx tsx
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_KEY_PREFIX, PHASE0_MODEL_ID, SESSION_COOKIE } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { MAX_MESSAGES } from "../../apps/coordinator/src/hardening.ts";
import { createWranglerTransport, FakeHost, parseSseContent, type E2eTransport, type Fetcher } from "./e2e.ts";

const DEFAULT_API = "http://127.0.0.1:8800";
const DEFAULT_USERS = 8;
const DEFAULT_POOL_EVERY = 4;
const DEFAULT_IP_PREFIX = "203.0.113.";
const PASSWORD = "sim-users-pass-1234";
const SHORT_PASSWORD = "a".repeat(11);
const SEED_CREDITS = 10_000_000;
const MODEL = PHASE0_MODEL_ID;
const USER_IP_SPAN = 250;
const EXTRA_IP_SPAN = 5;
const SIGNUP_BURST = 6;
const TOO_MANY_MESSAGES = MAX_MESSAGES + 1;
const LEASE_POLL_ATTEMPTS = 100;
const LEASE_POLL_DELAY_MS = 100;
const HEALTH_TIMEOUT_MS = 15_000;

export type CliArgs = {
  api: string;
  users: number;
  poolEvery: number;
  ipPrefix: string;
  ipSpoof: boolean | "auto";
  run: string;
  persistTo?: string;
  seedCredits: boolean;
  host: boolean;
  jsonOut?: string;
  help: boolean;
  opsKey?: string;
  opsEmail?: string;
};

export type SimOptions = Pick<CliArgs, "users" | "poolEvery" | "ipPrefix" | "run" | "host" | "seedCredits" | "opsKey" | "opsEmail"> & {
  ipSpoof?: boolean;
};

export type Scenario = { name: string; ok: boolean; detail: string };

export type SimResult = {
  scenarios: Scenario[];
  ok: number;
  total: number;
  skipped: string[];
};

type Session = { accountId: string; email: string; ip: string; cookie: string };

type SimUser = Session & {
  index: number;
  apiKey: string;
  apiKeyId: string;
  poolId: string | null;
  poolKey: string | null;
};

type PoolGroup = {
  owner: SimUser;
  members: SimUser[];
  poolId: string;
  inviteCode: string;
  full: boolean;
};

type Outcome = string | { skip: string };

type Sim = {
  transport: E2eTransport;
  opts: SimOptions;
  users: SimUser[];
  outsiders: Session[];
  groups: PoolGroup[];
  host: FakeHost | null;
  scenarios: Scenario[];
  skipped: string[];
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function has(args: string[], name: string): boolean {
  return args.includes(name);
}

export function parseArgs(argv: string[]): CliArgs {
  return {
    api: flag(argv, "--api") ?? process.env.NEURONPOOL_API_URL ?? DEFAULT_API,
    users: Number(flag(argv, "--users") ?? DEFAULT_USERS),
    poolEvery: Number(flag(argv, "--pool-every") ?? DEFAULT_POOL_EVERY),
    ipPrefix: flag(argv, "--ip-prefix") ?? DEFAULT_IP_PREFIX,
    ipSpoof: parseIpSpoof(flag(argv, "--ip-spoof")),
    run: flag(argv, "--run") ?? Date.now().toString(36),
    persistTo: flag(argv, "--persist-to"),
    seedCredits: has(argv, "--seed-credits"),
    host: !has(argv, "--no-host"),
    jsonOut: flag(argv, "--json"),
    help: has(argv, "--help") || has(argv, "-h"),
    opsKey: process.env.NEURONPOOL_OPS_KEY,
    opsEmail: process.env.NEURONPOOL_OPS_EMAIL,
  };
}

export function validateArgs(args: Pick<CliArgs, "users" | "poolEvery" | "run">): string | null {
  if (!Number.isInteger(args.users) || args.users < 1) return "--users must be an integer ≥ 1";
  if (!Number.isInteger(args.poolEvery) || args.poolEvery < 2) return "--pool-every must be an integer ≥ 2";
  if (!/^[A-Za-z0-9_-]+$/.test(args.run)) return "--run must be [A-Za-z0-9_-]+ (it goes into emails)";
  return null;
}

export function parseIpSpoof(value: string | undefined): boolean | "auto" {
  if (value === "on") return true;
  if (value === "off") return false;
  return "auto";
}

export function isLoopbackApi(api: string): boolean {
  try {
    const host = new URL(api).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function withoutClientIp(transport: E2eTransport): E2eTransport {
  return {
    ...transport,
    fetch: (path, init) => {
      if (!init?.headers) return transport.fetch(path, init);
      const headers = new Headers(init.headers as HeadersInit);
      headers.delete("CF-Connecting-IP");
      return transport.fetch(path, { ...init, headers });
    },
  };
}

export function userIp(prefix: string, index: number): string {
  return `${prefix}${index % USER_IP_SPAN}`;
}

export function extraIp(prefix: string, run: string): string {
  let hash = 0;
  for (const ch of run) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `${prefix}${USER_IP_SPAN + (hash % EXTRA_IP_SPAN)}`;
}

function userEmail(run: string, index: number): string {
  return `sim-${run}-u${index}@example.com`;
}

export function redact(text: string): string {
  return text
    .replace(/\b(sk|ht)-(neuronpool|sharepool)-[A-Za-z0-9_-]+/g, "$1-$2-…")
    .replace(new RegExp(`${SESSION_COOKIE}=[^;\\s"]+`, "g"), `${SESSION_COOKIE}=…`)
    .replace(/"session_id"\s*:\s*"[^"]*"/g, '"session_id":"…"')
    .replace(/\s+/g, " ")
    .trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "Content-Type": "application/json", ...extra };
}

function sessionHeaders(cookie: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: `${SESSION_COOKIE}=${cookie}`, "Content-Type": "application/json", ...extra };
}

function bearerHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extra };
}

function sessionCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    if (match?.[1]) return match[1];
  }
  return "";
}

async function readJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`non-JSON body (status ${res.status})`);
  }
}

async function errorCode(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
    if (body.error && typeof body.error === "object") {
      const { code, message } = body.error as { code?: unknown; message?: unknown };
      return typeof code === "string" ? code : typeof message === "string" ? message : "";
    }
  } catch {
  }
  return "";
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function expectError(res: Response, status: number, code: string, what: string): Promise<void> {
  const got = await errorCode(res);
  assert(
    res.status === status && got === code,
    `${what}: expected ${status} ${code}, got ${res.status} ${got || "(no error code)"}`,
  );
}

async function record(sim: Sim, name: string, fn: () => Promise<Outcome>): Promise<boolean> {
  try {
    const outcome = await fn();
    if (typeof outcome === "string") {
      sim.scenarios.push({ name, ok: true, detail: redact(outcome) });
      return true;
    }
    sim.scenarios.push({ name, ok: true, detail: redact(outcome.skip) });
    sim.skipped.push(name);
    return true;
  } catch (err) {
    sim.scenarios.push({ name, ok: false, detail: redact(err instanceof Error ? err.message : String(err)) });
    return false;
  }
}

function signupRequest(fetch: Fetcher, email: string, ip: string, password = PASSWORD): Promise<Response> {
  return fetch("/v1/auth/signup", {
    method: "POST",
    headers: jsonHeaders({ "CF-Connecting-IP": ip }),
    body: JSON.stringify({ email, password, accepted_terms: true }),
  });
}

async function signupSession(fetch: Fetcher, email: string, ip: string): Promise<Session> {
  const res = await signupRequest(fetch, email, ip);
  assert(res.status === 200, `signup ${email} from ${ip} → ${res.status} ${await errorCode(res.clone())}`);
  const cookie = sessionCookie(res);
  assert(cookie, `signup ${email} did not set a ${SESSION_COOKIE} cookie`);
  const { account } = await readJson<{ account: { id: string } }>(res);
  assert(account?.id, `signup ${email} returned no account id`);
  return { accountId: account.id, email, ip, cookie };
}

function groupMembers(group: PoolGroup): SimUser[] {
  return [group.owner, ...group.members];
}

function outsiderFor(sim: Sim, group: PoolGroup): Session | null {
  const next = sim.users[group.owner.index + sim.opts.poolEvery];
  if (next) return next;
  if (group.owner.index > 0) return sim.users[0] ?? null;
  return sim.outsiders[0] ?? null;
}

async function serveFor(host: FakeHost, pending: Promise<Response>, reply: string): Promise<Response> {
  const settled: { res: Response | null } = { res: null };
  const watched = pending.then((res) => {
    settled.res = res;
    return res;
  });
  for (let i = 0; i < LEASE_POLL_ATTEMPTS; i++) {
    const served = await host.serveOnce(reply);
    if (served) return watched;
    if (settled.res && settled.res.status !== 200) return watched;
    await sleep(LEASE_POLL_DELAY_MS);
  }
  throw new Error("no job appeared on the lease queue");
}

async function scenarioSignup(sim: Sim): Promise<Outcome> {
  const { transport, opts } = sim;
  for (let i = 0; i < opts.users; i++) {
    const session = await signupSession(transport.fetch, userEmail(opts.run, i), userIp(opts.ipPrefix, i));
    const me = await readJson<{ account: { id: string; email: string } | null }>(
      await transport.fetch("/v1/auth/me", { headers: sessionHeaders(session.cookie) }),
    );
    assert(me.account?.id === session.accountId, `u${i}: /v1/auth/me did not return the signed-up account`);
    sim.users.push({ ...session, index: i, apiKey: "", apiKeyId: "", poolId: null, poolKey: null });
  }
  if (opts.seedCredits) {
    for (const user of sim.users) await transport.credit(user.accountId, SEED_CREDITS);
  }
  const last = userIp(opts.ipPrefix, opts.users - 1);
  const seeded = opts.seedCredits ? `; seeded ${SEED_CREDITS} microUSD each` : "";
  return `${opts.users} users signed up from ${userIp(opts.ipPrefix, 0)}..${last}; /v1/auth/me ok${seeded}`;
}

async function scenarioPasswordShort(sim: Sim, ip: string): Promise<Outcome> {
  const res = await signupRequest(sim.transport.fetch, `sim-${sim.opts.run}-short@example.com`, ip, SHORT_PASSWORD);
  if (sim.opts.ipSpoof === false && res.status === 429) {
    return { skip: "short-password probe hit the shared-IP signup limit first (edge-enforced 429); re-run after Retry-After to see the 400" };
  }
  await expectError(res, 400, "password_short", "11-char password");
  return `11-char password → 400 password_short (attempt 1 from ${ip})`;
}

async function scenarioTermsRequired(sim: Sim, ip: string): Promise<Outcome> {
  const form = new URLSearchParams({ email: `sim-${sim.opts.run}-terms@example.com`, password: PASSWORD });
  const res = await sim.transport.fetch("/signup", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip },
    body: form.toString(),
  });
  if (sim.opts.ipSpoof === false && res.status === 429) {
    return { skip: "terms probe hit the shared-IP signup limit first (edge-enforced 429); re-run after Retry-After to see the 400" };
  }
  if ((await sim.transport.fetch("/terms", { method: "GET" })).status === 404) {
    assert(res.status === 302, `HTML /signup on a copy without terms → ${res.status}, expected 302`);
    return "HTML POST /signup on a copy without terms → 302 (attempt 2)";
  }
  const html = await res.text();
  assert(res.status === 400, `HTML /signup without accepted_terms → ${res.status}, expected 400`);
  assert((res.headers.get("content-type") ?? "").includes("text/html"), "HTML /signup did not answer with HTML");
  assert(html.includes("Agree to the terms to continue"), "HTML /signup 400 did not render the terms_required copy");
  return "HTML POST /signup without accepted_terms → 400 terms_required (attempt 2)";
}

async function scenarioEmailTaken(sim: Sim, ip: string): Promise<Outcome> {
  const taken = sim.users[0];
  assert(taken, "no signed-up user to duplicate");
  const res = await signupRequest(sim.transport.fetch, taken.email, ip);
  if (sim.opts.ipSpoof === false && res.status === 429) {
    return { skip: "duplicate-email probe hit the shared-IP signup limit first (edge-enforced 429); re-run after Retry-After to see the 409" };
  }
  await expectError(res, 409, "email_taken", "duplicate email");
  return "duplicate email → 409 email_taken (attempt 3)";
}

async function scenarioSignupRateLimit(sim: Sim, ip: string, attemptsSoFar: number): Promise<Outcome> {
  const { transport, opts } = sim;
  for (let attempt = attemptsSoFar + 1; attempt <= SIGNUP_BURST; attempt++) {
    const email = `sim-${opts.run}-extra${attempt}@example.com`;
    const res = await signupRequest(transport.fetch, email, ip);
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      const code = await errorCode(res);
      assert(retryAfter, `429 at attempt ${attempt} without a Retry-After header`);
      assert(code === "rate_limited", `429 at attempt ${attempt} with error ${code || "(none)"}, expected rate_limited`);
      if (opts.ipSpoof === false) return `429 rate_limited at burst attempt ${attempt} (edge-enforced, shared IP), Retry-After ${retryAfter}s`;
      assert(
        attempt === SIGNUP_BURST,
        `429 at attempt ${attempt}/${SIGNUP_BURST} from ${ip} — window still hot from an earlier run? (Retry-After ${retryAfter}s)`,
      );
      return `429 rate_limited at attempt ${SIGNUP_BURST}/${SIGNUP_BURST} from ${ip}, Retry-After ${retryAfter}s`;
    }
    assert(res.status === 200, `burst attempt ${attempt} → ${res.status} ${await errorCode(res.clone())}`);
    const cookie = sessionCookie(res);
    const { account } = await readJson<{ account: { id: string } }>(res);
    if (cookie && account?.id) sim.outsiders.push({ accountId: account.id, email, ip, cookie });
  }
  return { skip: `rate limits not enforced (${SIGNUP_BURST}/${SIGNUP_BURST} signup attempts from ${ip} were accepted)` };
}

async function scenarioLogin(sim: Sim): Promise<Outcome> {
  const { transport } = sim;
  for (const user of sim.users) {
    const res = await transport.fetch("/v1/auth/login", {
      method: "POST",
      headers: jsonHeaders({ "CF-Connecting-IP": user.ip }),
      body: JSON.stringify({ email: user.email, password: PASSWORD }),
    });
    assert(res.status === 200, `u${user.index} login → ${res.status} ${await errorCode(res.clone())}`);
    const cookie = sessionCookie(res);
    const { account } = await readJson<{ account: { id: string } }>(res);
    assert(cookie && account?.id === user.accountId, `u${user.index} login returned no session for the account`);
    user.cookie = cookie;
  }
  const first = sim.users[0];
  assert(first, "no users to log in");
  const wrong = await transport.fetch("/v1/auth/login", {
    method: "POST",
    headers: jsonHeaders({ "CF-Connecting-IP": first.ip }),
    body: JSON.stringify({ email: first.email, password: `${PASSWORD}-wrong` }),
  });
  await expectError(wrong, 401, "invalid_credentials", "wrong password");
  return `${sim.users.length} logins ok; wrong password → 401 invalid_credentials`;
}

async function mintKey(fetch: Fetcher, cookie: string, body: Record<string, unknown>, what: string) {
  const res = await fetch("/v1/api-keys", { method: "POST", headers: sessionHeaders(cookie), body: JSON.stringify(body) });
  assert(res.status === 200, `${what}: POST /v1/api-keys → ${res.status} ${await errorCode(res.clone())}`);
  const key = await readJson<{ id: string; key: string; prefix: string; pool_id: string | null }>(res);
  assert(key.key?.startsWith("sk-"), `${what}: minted key does not start with sk-`);
  return key;
}

async function scenarioKeys(sim: Sim): Promise<Outcome> {
  const { transport } = sim;
  type Listed = { keys: Array<{ id: string; revoked_at: number | null }> };
  for (const user of sim.users) {
    const minted = await mintKey(transport.fetch, user.cookie, { name: "sim-personal" }, `u${user.index}`);
    const listed = await readJson<Listed>(await transport.fetch("/v1/api-keys", { headers: sessionHeaders(user.cookie) }));
    assert(
      listed.keys.some((k) => k.id === minted.id && k.revoked_at === null),
      `u${user.index}: GET /v1/api-keys does not list the new key`,
    );
    user.apiKey = minted.key;
    user.apiKeyId = minted.id;
  }
  const first = sim.users[0];
  assert(first, "no users to mint keys for");
  const doomed = await mintKey(transport.fetch, first.cookie, { name: "sim-revoke" }, "u0 extra");
  const del = await transport.fetch(`/v1/api-keys/${doomed.id}`, { method: "DELETE", headers: sessionHeaders(first.cookie) });
  assert(del.status === 200, `DELETE /v1/api-keys/:id → ${del.status} ${await errorCode(del.clone())}`);
  const use = await transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: bearerHeaders(doomed.key),
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "ping" }], max_tokens: 8 }),
  });
  await expectError(use, 401, "invalid_api_key", "revoked key");
  return `${sim.users.length} ${API_KEY_PREFIX}… keys minted and listed; revoked key → 401 invalid_api_key`;
}

async function scenarioPoolCreate(sim: Sim): Promise<Outcome> {
  const { transport, opts } = sim;
  for (let o = 0; o < sim.users.length; o += opts.poolEvery) {
    const owner = sim.users[o];
    assert(owner, `no user at index ${o}`);
    const res = await transport.fetch("/v1/pools", {
      method: "POST",
      headers: sessionHeaders(owner.cookie),
      body: JSON.stringify({ name: `sim-${opts.run}-pool-${o}`, routing_mode: "pool" }),
    });
    assert(res.status === 201, `u${o}: POST /v1/pools → ${res.status} ${await errorCode(res.clone())}`);
    const { pool } = await readJson<{ pool: { id: string; routing_mode: string; role: string } }>(res);
    assert(pool.routing_mode === "pool" && pool.role === "owner", `u${o}: pool created with ${pool.routing_mode}/${pool.role}`);
    owner.poolId = pool.id;
    const members = sim.users.slice(o + 1, o + opts.poolEvery);
    for (const m of members) m.poolId = pool.id;
    sim.groups.push({ owner, members, poolId: pool.id, inviteCode: "", full: members.length === opts.poolEvery - 1 });
  }
  const partial = sim.groups.filter((g) => !g.full).length;
  return `${sim.groups.length} pools (routing_mode pool), owners every ${opts.poolEvery}th user${partial ? `; ${partial} trailing partial group` : ""}`;
}

async function scenarioInviteJoin(sim: Sim): Promise<Outcome> {
  const { transport, opts } = sim;
  const maxUses = opts.poolEvery - 1;
  let joins = 0;
  let repeats = 0;
  for (const group of sim.groups) {
    const o = group.owner.index;
    const res = await transport.fetch(`/v1/pools/${group.poolId}/invites`, {
      method: "POST",
      headers: sessionHeaders(group.owner.cookie),
      body: JSON.stringify({ max_uses: maxUses, expires_in_hours: 1 }),
    });
    assert(res.status === 201, `u${o}: POST /v1/pools/:id/invites → ${res.status} ${await errorCode(res.clone())}`);
    const { invite } = await readJson<{ invite: { code: string; max_uses: number | null; expires_at: number | null } }>(res);
    assert(invite.code && invite.max_uses === maxUses, `u${o}: invite has max_uses ${invite.max_uses}, expected ${maxUses}`);
    assert(invite.expires_at !== null && invite.expires_at > Date.now(), `u${o}: invite expires_at is not in the future`);
    group.inviteCode = invite.code;

    for (const member of group.members) {
      const join = await transport.fetch("/v1/pools/join", {
        method: "POST",
        headers: sessionHeaders(member.cookie),
        body: JSON.stringify({ code: invite.code }),
      });
      assert(join.status === 200, `u${member.index}: POST /v1/pools/join → ${join.status} ${await errorCode(join.clone())}`);
      const body = await readJson<{ pool: { id: string; role: string }; joined: boolean }>(join);
      assert(body.joined === true && body.pool.id === group.poolId, `u${member.index}: join returned joined=${body.joined}`);
      assert(body.pool.role === "member", `u${member.index}: joined with role ${body.pool.role}, expected member`);
      joins++;
    }
    const again = group.members[0];
    if (again) {
      const repeat = await transport.fetch("/v1/pools/join", {
        method: "POST",
        headers: sessionHeaders(again.cookie),
        body: JSON.stringify({ code: invite.code }),
      });
      assert(repeat.status === 200, `u${again.index}: repeat join → ${repeat.status}`);
      const body = await readJson<{ joined: boolean }>(repeat);
      assert(body.joined === false, `u${again.index}: repeat join returned joined=${body.joined}, expected false`);
      repeats++;
    }
  }
  return `${sim.groups.length} invites (max_uses ${maxUses}, 1h); ${joins} joins → joined:true; ${repeats} repeats → joined:false`;
}

async function scenarioInviteUsedUp(sim: Sim): Promise<Outcome> {
  const { transport } = sim;
  let checked = 0;
  const reasons: string[] = [];
  for (const group of sim.groups) {
    if (!group.full) {
      reasons.push(`pool-${group.owner.index} partial (invite not used up)`);
      continue;
    }
    const outsider = outsiderFor(sim, group);
    if (!outsider) {
      reasons.push(`pool-${group.owner.index}: no outsider account (signup burst produced none)`);
      continue;
    }
    const res = await transport.fetch("/v1/pools/join", {
      method: "POST",
      headers: sessionHeaders(outsider.cookie),
      body: JSON.stringify({ code: group.inviteCode }),
    });
    await expectError(res, 410, "invite_used_up", `pool-${group.owner.index}: ${sim.opts.poolEvery + 1}th redeem`);
    checked++;
  }
  if (checked === 0) return { skip: `skipped: ${reasons.join("; ")}` };
  return `${checked} used-up redeems → 410 invite_used_up${reasons.length ? ` (${reasons.join("; ")})` : ""}`;
}

async function scenarioPoolKeys(sim: Sim): Promise<Outcome> {
  let minted = 0;
  for (const group of sim.groups) {
    for (const member of groupMembers(group)) {
      const key = await mintKey(sim.transport.fetch, member.cookie, { name: "sim-pool", pool_id: group.poolId }, `u${member.index}`);
      assert(key.pool_id === group.poolId, `u${member.index}: pool key bound to ${key.pool_id}`);
      member.poolKey = key.key;
      minted++;
    }
  }
  return `${minted} pool-scoped keys minted across ${sim.groups.length} pools`;
}

async function scenarioNonMemberKey(sim: Sim): Promise<Outcome> {
  let checked = 0;
  for (const group of sim.groups) {
    const outsider = outsiderFor(sim, group);
    if (!outsider) continue;
    const res = await sim.transport.fetch("/v1/api-keys", {
      method: "POST",
      headers: sessionHeaders(outsider.cookie),
      body: JSON.stringify({ name: "sim-intruder", pool_id: group.poolId }),
    });
    await expectError(res, 403, "forbidden", `pool-${group.owner.index}: non-member pool key`);
    checked++;
  }
  if (checked === 0) return { skip: "skipped: no outsider account (signup burst produced none)" };
  return `${checked} non-member pool keys → 403 forbidden`;
}

async function scenarioPoolMembers(sim: Sim): Promise<Outcome> {
  type PoolView = { members: Array<{ account_id: string; role: string }>; counts: { members: number } };
  for (const group of sim.groups) {
    const res = await sim.transport.fetch(`/v1/pools/${group.poolId}`, { headers: sessionHeaders(group.owner.cookie) });
    assert(res.status === 200, `pool-${group.owner.index}: GET /v1/pools/:id → ${res.status}`);
    const view = await readJson<PoolView>(res);
    const expected = groupMembers(group);
    assert(view.members.length === expected.length, `pool-${group.owner.index}: ${view.members.length} members, expected ${expected.length}`);
    for (const member of expected) {
      const row = view.members.find((m) => m.account_id === member.accountId);
      const role = member === group.owner ? "owner" : "member";
      assert(row?.role === role, `pool-${group.owner.index}: u${member.index} listed as ${row?.role ?? "missing"}, expected ${role}`);
    }
    assert(view.counts.members === expected.length, `pool-${group.owner.index}: counts.members ${view.counts.members}`);
  }
  return `GET /v1/pools/:id lists owner + members for ${sim.groups.length} pools`;
}

async function scenarioHost(sim: Sim): Promise<Outcome> {
  const { transport, opts } = sim;
  const group = sim.groups[0];
  if (opts.host) {
    assert(group, "no pool to attach a host to");
    const tokenRes = await transport.fetch("/v1/host-tokens", { method: "POST", headers: sessionHeaders(group.owner.cookie) });
    assert(tokenRes.status === 200, `POST /v1/host-tokens → ${tokenRes.status}`);
    const { token } = await readJson<{ token: string }>(tokenRes);
    assert(token, "host-tokens returned no token");
    const sealPriv = x25519.utils.randomSecretKey();
    const reg = await transport.fetch("/v1/host/register", {
      method: "POST",
      headers: bearerHeaders(token),
      body: JSON.stringify({
        sell_idle: true,
        os: "linux",
        hostname: `sim-${opts.run}-host`,
        runner: "llamacpp",
        models: [MODEL],
        seal_pubkey: Buffer.from(x25519.getPublicKey(sealPriv)).toString("base64"),
      }),
    });
    assert(reg.status === 200, `POST /v1/host/register → ${reg.status} ${await errorCode(reg.clone())}`);
    const { host } = await readJson<{ host: { id: string } }>(reg);
    const attach = await transport.fetch(`/v1/pools/${group.poolId}/hosts`, {
      method: "POST",
      headers: sessionHeaders(group.owner.cookie),
      body: JSON.stringify({ host_id: host.id }),
    });
    assert(attach.status === 200, `POST /v1/pools/:id/hosts → ${attach.status} ${await errorCode(attach.clone())}`);
    sim.host = new FakeHost(transport.fetch, token, host.id, sealPriv);
  }
  const models = await readJson<{ data: Array<{ id: string; providers_online: number }> }>(await transport.fetch("/v1/models"));
  const listed = models.data.find((m) => m.id === MODEL);
  assert(listed && listed.providers_online >= 1, `GET /v1/models: ${MODEL} has ${listed?.providers_online ?? 0} providers online`);
  return opts.host && group
    ? `FakeHost registered by u${group.owner.index}, attached to pool-${group.owner.index}; /v1/models: ${MODEL} providers_online=${listed.providers_online}`
    : `--no-host: external host serving; /v1/models: ${MODEL} providers_online=${listed.providers_online}`;
}

async function scenarioPoolChat(sim: Sim): Promise<Outcome> {
  const { transport, host } = sim;
  const group = sim.groups[0];
  assert(group, "no pool");
  if (!host && !sim.opts.host) return { skip: "skipped: --no-host (an external host cannot be attached to the simulated pool)" };
  assert(host, "not run: F.host failed");
  let streamed = 0;
  let plain = 0;
  for (const member of groupMembers(group)) {
    assert(member.poolKey, `u${member.index} has no pool key`);
    const stream = member.index % 2 === 0;
    const pending = transport.fetch("/v1/chat/completions", {
      method: "POST",
      headers: bearerHeaders(member.poolKey, { "X-NeuronPool-Route": "pool" }),
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: `hi from u${member.index}` }],
        max_tokens: 8,
        ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      }),
    });
    const res = await serveFor(host, pending, `sim-ok-u${member.index}`);
    assert(res.status === 200, `u${member.index} pool chat → ${res.status} ${await errorCode(res.clone())}`);
    const poolHeader = res.headers.get("X-NeuronPool-Pool");
    assert(poolHeader === group.poolId, `u${member.index}: X-NeuronPool-Pool ${poolHeader}, expected the pool id`);
    if (stream) {
      assert((res.headers.get("content-type") ?? "").includes("text/event-stream"), `u${member.index}: stream was not SSE`);
      const sse = parseSseContent(await res.text());
      assert(sse.tokens.length > 0 && sse.done, `u${member.index}: stream had ${sse.tokens.length} tokens, done=${sse.done}`);
      streamed++;
    } else {
      const body = await readJson<{ choices?: Array<{ message?: { content?: string } }> }>(res);
      assert(body.choices?.[0]?.message?.content, `u${member.index}: completion had no content`);
      plain++;
    }
  }
  return `${streamed} streamed + ${plain} non-stream pool completions → 200 with content (X-NeuronPool-Pool set)`;
}

async function scenarioNoPoolHosts(sim: Sim): Promise<Outcome> {
  const unhosted = sim.groups.filter((g, i) => i > 0 || !sim.host);
  if (unhosted.length === 0) return { skip: "skipped: only one pool and it has the host (users ≤ pool-every)" };
  let checked = 0;
  for (const group of unhosted) {
    for (const member of groupMembers(group)) {
      assert(member.poolKey, `u${member.index} has no pool key`);
      const res = await sim.transport.fetch("/v1/chat/completions", {
        method: "POST",
        headers: bearerHeaders(member.poolKey, { "X-NeuronPool-Route": "pool" }),
        body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
      });
      await expectError(res, 503, "no_pool_hosts", `u${member.index} pool chat without a pool host`);
      checked++;
    }
  }
  return `${checked} members of ${unhosted.length} host-less pool(s) → 503 no_pool_hosts`;
}

async function scenarioSelfNoHosts(sim: Sim): Promise<Outcome> {
  const user = sim.host ? sim.users.find((u) => u.index !== sim.groups[0]?.owner.index) : sim.users[0];
  if (!user) return { skip: "skipped: every user owns a host (needs --users ≥ 2)" };
  assert(user.apiKey, `u${user.index} has no personal key`);
  const res = await sim.transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: bearerHeaders(user.apiKey, { "X-NeuronPool-Route": "self" }),
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  });
  await expectError(res, 503, "no_self_hosts", `u${user.index} self route`);
  return `u${user.index} personal key + X-NeuronPool-Route: self → 503 no_self_hosts`;
}

async function scenarioBadKey(sim: Sim): Promise<Outcome> {
  const res = await sim.transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: bearerHeaders(`${API_KEY_PREFIX}${"0".repeat(32)}`),
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  });
  await expectError(res, 401, "invalid_api_key", "bad key");
  return "unknown key → 401 invalid_api_key";
}

async function scenarioModelNotFound(sim: Sim): Promise<Outcome> {
  const user = sim.users[0];
  assert(user?.apiKey, "no personal key");
  const res = await sim.transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: bearerHeaders(user.apiKey),
    body: JSON.stringify({ model: `sim-${sim.opts.run}-no-such-model`, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  });
  await expectError(res, 404, "model_not_found", "unknown model");
  return "unknown model → 404 model_not_found";
}

async function scenarioTooManyMessages(sim: Sim): Promise<Outcome> {
  const user = sim.users[0];
  assert(user?.apiKey, "no personal key");
  const messages = Array.from({ length: TOO_MANY_MESSAGES }, () => ({ role: "user", content: "x" }));
  const res = await sim.transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: bearerHeaders(user.apiKey),
    body: JSON.stringify({ model: MODEL, messages, max_tokens: 8 }),
  });
  await expectError(res, 413, "too_many_messages", `${TOO_MANY_MESSAGES} messages`);
  return `${TOO_MANY_MESSAGES} messages → 413 too_many_messages`;
}

async function scenarioUsage(sim: Sim): Promise<Outcome> {
  const group = sim.groups[0];
  if (!sim.opts.host) return { skip: "skipped: --no-host (no pool job was served)" };
  assert(sim.host && group, "not run: F.host failed");
  const member = group.members[0] ?? group.owner;
  assert(member.poolKey, `u${member.index} has no pool key`);
  const res = await sim.transport.fetch("/v1/usage", { headers: bearerHeaders(member.poolKey) });
  assert(res.status === 200, `GET /v1/usage → ${res.status}`);
  const usage = await readJson<{ totals: { jobs: number }; jobs: Array<{ status: string }> }>(res);
  assert(usage.totals.jobs >= 1, `u${member.index}: usage.totals.jobs ${usage.totals.jobs}, expected ≥ 1`);
  assert(usage.jobs.some((j) => j.status === "completed"), `u${member.index}: no completed job in usage.jobs`);
  return `u${member.index} GET /v1/usage: ${usage.totals.jobs} job(s)`;
}

async function scenarioOpsNotify(sim: Sim): Promise<Outcome> {
  const key = sim.opts.opsKey?.trim();
  if (!key) return { skip: "skipped: set NEURONPOOL_OPS_KEY to exercise /ops/notify/test" };
  const path = "/ops/notify/test";
  const wrong = await sim.transport.fetch(path, {
    method: "POST",
    headers: bearerHeaders("not-the-ops-key"),
    body: JSON.stringify({ to: "ops@example.com" }),
  });
  await expectError(wrong, 401, "unauthorized", "ops notify with a wrong key");
  const bad = await sim.transport.fetch(path, {
    method: "POST",
    headers: bearerHeaders(key),
    body: JSON.stringify({ to: "not-an-address" }),
  });
  await expectError(bad, 400, "invalid_to", "ops notify with a bad address");
  const negatives = "wrong key → 401, bad address → 400";
  const to = sim.opts.opsEmail?.trim();
  if (!to) return `${negatives}; live send skipped (set NEURONPOOL_OPS_EMAIL to a mailbox you control)`;
  const res = await sim.transport.fetch(path, { method: "POST", headers: bearerHeaders(key), body: JSON.stringify({ to }) });
  const body = await readJson<{ sent?: boolean; transport?: string; error?: string; detail?: string }>(res);
  if (res.status === 200 && body.sent) return `${negatives}; test mail sent via ${body.transport}`;
  if (res.status === 503 && body.error === "email_unconfigured") return `${negatives}; no e-mail transport configured`;
  if (res.status === 502 && body.error === "send_failed") {
    return `${negatives}; ${body.transport} refused the send: ${body.detail ?? "(no detail)"}`;
  }
  throw new Error(`ops notify live send → ${res.status} ${body.error ?? "(no error code)"}`);
}

export async function runSim(rawTransport: E2eTransport, opts: SimOptions): Promise<SimResult> {
  const transport = opts.ipSpoof === false ? withoutClientIp(rawTransport) : rawTransport;
  const invalid = validateArgs(opts);
  if (invalid) throw new Error(invalid);
  const sim: Sim = { transport, opts, users: [], outsiders: [], groups: [], host: null, scenarios: [], skipped: [] };
  const negativesIp = extraIp(opts.ipPrefix, opts.run);

  await record(sim, "A.signup", () => scenarioSignup(sim));
  await record(sim, "B.password_short", () => scenarioPasswordShort(sim, negativesIp));
  await record(sim, "B.terms_required", () => scenarioTermsRequired(sim, negativesIp));
  await record(sim, "B.email_taken", () => scenarioEmailTaken(sim, negativesIp));
  await record(sim, "B.rate_limit", () => scenarioSignupRateLimit(sim, negativesIp, 3));
  await record(sim, "C.login", () => scenarioLogin(sim));
  await record(sim, "D.keys", () => scenarioKeys(sim));
  await record(sim, "E.pool_create", () => scenarioPoolCreate(sim));
  await record(sim, "E.invite_join", () => scenarioInviteJoin(sim));
  await record(sim, "E.invite_used_up", () => scenarioInviteUsedUp(sim));
  await record(sim, "E.pool_keys", () => scenarioPoolKeys(sim));
  await record(sim, "E.non_member_key", () => scenarioNonMemberKey(sim));
  await record(sim, "E.pool_members", () => scenarioPoolMembers(sim));
  await record(sim, "F.host", () => scenarioHost(sim));
  await record(sim, "G.pool_chat", () => scenarioPoolChat(sim));
  await record(sim, "G.no_pool_hosts", () => scenarioNoPoolHosts(sim));
  await record(sim, "G.self_no_hosts", () => scenarioSelfNoHosts(sim));
  await record(sim, "G.bad_key", () => scenarioBadKey(sim));
  await record(sim, "G.model_not_found", () => scenarioModelNotFound(sim));
  await record(sim, "G.too_many_messages", () => scenarioTooManyMessages(sim));
  await record(sim, "H.usage", () => scenarioUsage(sim));
  await record(sim, "I.ops_notify", () => scenarioOpsNotify(sim));

  const ok = sim.scenarios.filter((s) => s.ok).length;
  return { scenarios: sim.scenarios, ok, total: sim.scenarios.length, skipped: sim.skipped };
}

export function formatTable(scenarios: Scenario[]): string {
  const width = Math.max("name".length, ...scenarios.map((s) => s.name.length));
  const rows = scenarios.map((s) => `${s.name.padEnd(width)} | ${s.ok ? "ok  " : "FAIL"} | ${s.detail}`);
  return [`${"name".padEnd(width)} | ok   | detail`, ...rows].join("\n");
}

async function waitForHealth(api: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${api.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
    }
    await sleep(500);
  }
  throw new Error(`coordinator not healthy at ${api} (is wrangler dev running there?)`);
}

function helpText(): string {
  return [
    "scripts/testing/sim-users.ts — N simulated users against a running coordinator",
    "",
    `  --api URL              coordinator (default ${DEFAULT_API})`,
    `  --users N              simulated users (default ${DEFAULT_USERS})`,
    `  --pool-every K         every K-th user owns a pool, the next K-1 join it (default ${DEFAULT_POOL_EVERY}, min 2)`,
    `  --ip-prefix P          CF-Connecting-IP prefix; user i gets P + (i % ${USER_IP_SPAN}) (default ${DEFAULT_IP_PREFIX})`,
    "  --ip-spoof on|off      send that header (default: on for 127.0.0.1/localhost, off elsewhere — the edge 403s it; keep --users ≤ 2 there so the signup negatives still run)",
    "  --run TAG              email suffix so re-runs on one DB do not collide (default: Date.now() base36)",
    `  --seed-credits         seed ${SEED_CREDITS} microUSD per user via wrangler d1 execute (needs --persist-to)`,
    "  --persist-to DIR       D1 state dir of the attached `wrangler dev --persist-to` server",
    "  --no-host              do not start an in-process FakeHost (a host is already serving)",
    "  --json PATH            write {scenarios, ok, total, skipped} as JSON",
    "",
    "  NEURONPOOL_OPS_KEY     env (never argv): run I.ops_notify against POST /ops/notify/test",
    "  NEURONPOOL_OPS_EMAIL   env: a mailbox you control for its live send; unset runs the negatives only",
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(helpText());
    return 0;
  }
  const invalid = validateArgs(args);
  if (invalid) {
    console.error(`sim-users: ${invalid}`);
    return 1;
  }
  try {
    await waitForHealth(args.api, HEALTH_TIMEOUT_MS);
    const transport = await createWranglerTransport(args.api, args.persistTo);
    const result = await runSim(transport, { ...args, ipSpoof: args.ipSpoof === "auto" ? isLoopbackApi(args.api) : args.ipSpoof });
    console.log(formatTable(result.scenarios));
    console.log(`sim ok: ${result.ok}/${result.total}${result.skipped.length ? ` (skipped: ${result.skipped.join(", ")})` : ""}`);
    if (args.jsonOut) {
      const out = {
        api: args.api,
        run: args.run,
        users: args.users,
        pool_every: args.poolEvery,
        ok: result.ok,
        total: result.total,
        skipped: result.skipped,
        scenarios: result.scenarios,
      };
      await writeFile(args.jsonOut, `${JSON.stringify(out, null, 2)}\n`);
    }
    return result.ok === result.total ? 0 : 1;
  } catch (err) {
    console.error(`sim-users FAILED: ${redact(err instanceof Error ? err.message : String(err))}`);
    return 1;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
