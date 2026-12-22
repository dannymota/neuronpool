import { computerName } from "../hosts/name";
import { pauseFrom } from "../hosts/pause";
import { recordAudit } from "../accounts/audit";
import { boundedHardware, boundedModelList, CHALLENGE_INTERVAL_MS, COORDINATOR_ID, HOST_KEY_ROTATION_GRACE_MS, hostKeyRotateMessage, hostOnline, isEdrProvider, isRunnerId, LEASE_MS, OFFLINE_AFTER_MS, parseLibraryReports, PHASE0_RUNNER, UNKNOWN_RUNNER_MESSAGE, usableSealKey, buildAttestationMessage } from "@neuronpool/shared";
import { connectComputer } from "../jobs/ring";
import type { AbandonNotify } from "../billing/metering";
import type { JobHub } from "../jobs/job-hub";
import { failShadowProbe } from "../jobs/shadow";
import { evaluateTrust, verifyEd25519 } from "../hosts/blessed";
import { coercePosture, notifyIfChallengeStreak, verifyChallengeAnswer } from "../hosts/challenge";
import { libraryOf } from "../models/library";
import { randomId } from "../crypto";
import { log } from "../log";
import { defaultEdrHttpClient } from "../hosts/edr";
import { outsideFetch } from "../outside";
import { type EdrReported, type EdrTrustOutcome, resolveEdrTrust } from "../hosts/edr/verify";
import { accountFromCookie, accountFromManagingKey, computerFrom, hostFromToken, isComputer, computerToken, givenName, readBody, safeJson, textOf, type App, type AppDeps } from "../http";
import { parseCfIpCountry } from "../integrations/openrouter";
import { reputationState } from "../hosts/reputation";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import type { NeuronpoolStore, ReportOrder } from "../storage/store";
import type { Bindings, Host, TrustLevel } from "../types";

async function setHostTrust(store: NeuronpoolStore, host: Host, trust: TrustLevel, now: number): Promise<void> {
  if ((host.trust_level ?? "none") === trust) return;
  await store.setHostFields(host.id, { trust_level: trust }, now);
}

function parseReportedEdr(input: unknown): EdrReported | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const provider = obj.provider;
  const deviceId = obj.device_id;
  if (!isEdrProvider(provider) || typeof deviceId !== "string" || deviceId.trim() === "") return null;
  return { provider, device_id: deviceId.trim() };
}

async function persistReportedEdr(
  store: NeuronpoolStore,
  host: Host,
  reported: EdrReported | null,
  now: number,
): Promise<Host> {
  if (!reported) return host;
  if ((host.edr_provider ?? null) === reported.provider && (host.edr_device_id ?? null) === reported.device_id) {
    return host;
  }
  return (await store.setHostFields(host.id, { edr_provider: reported.provider, edr_device_id: reported.device_id }, now)) ?? host;
}

async function applyEdrTrust(
  store: NeuronpoolStore,
  env: Bindings,
  deps: AppDeps,
  host: Host,
  reported: EdrReported | null,
  baseTier: TrustLevel,
  now: number,
): Promise<EdrTrustOutcome> {
  const host2 = await persistReportedEdr(store, host, reported, now);
  const http = deps.edrHttp ?? defaultEdrHttpClient(outsideFetch(env, deps.outsideFetch));
  const outcome = await resolveEdrTrust({ store, host: host2, reported, baseTier, http, kmsKey: env.EDR_KMS_KEY, now });
  if (outcome.tier === "edr") {
    await store.updateHostEdr(host2.id, { edr_score: outcome.score, edr_verified_at: now, trust_level: "edr" }, now);
  } else if ((host2.trust_level ?? "none") === "edr" || host2.edr_verified_at != null) {
    await store.updateHostEdr(host2.id, { edr_verified_at: null, trust_level: outcome.tier }, now);
  } else {
    await setHostTrust(store, host2, outcome.tier, now);
  }
  return outcome;
}

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

function toFlag(value: unknown): number {
  return value === true || value === 1 || value === "1" || value === "true" ? 1 : 0;
}

export const COMPUTERS_PER_ACCOUNT = 1000;

function computerLimit(env: Bindings): number {
  const set = Number(env.MAX_COMPUTERS_PER_ACCOUNT);
  return Number.isInteger(set) && set > 0 ? set : COMPUTERS_PER_ACCOUNT;
}

function reportOrder(value: unknown): ReportOrder | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [run, seq] = value as unknown[];
  return Number.isSafeInteger(run) && Number.isSafeInteger(seq) && (run as number) >= 0 && (seq as number) > 0 ? { run: run as number, seq: seq as number } : null;
}

export async function libraryAnswer(store: NeuronpoolStore, host: Host, body: Record<string, unknown>, now: number) {
  if (host.library_rev == null) return {};
  await store.reportHostModels(host.id, parseLibraryReports(body.library_report), now, reportOrder(body.library_order));
  return body.library_rev === host.library_rev ? {} : { library: await libraryOf(store, host) };
}

async function handleHeartbeatChallenge(
  store: NeuronpoolStore,
  host: Host,
  now: number,
): Promise<{ id: string; nonce: string } | null> {
  const latest = await store.getLatestHostChallenge(host.id);
  if (latest && now - latest.issued_at <= CHALLENGE_INTERVAL_MS) return null;

  if (latest && latest.answered_at == null) {
    await setHostTrust(store, host, "none", now);
  }

  const id = randomId();
  const nonce = randomId();
  await store.createHostChallenge({ id, host_id: host.id, nonce, issued_at: now, answered_at: null, ok: null });
  return { id, nonce };
}

type ShownKeys = { signPubkey: string | null; sealPubkey: string | null; tokenId: string; build: string | null; nonce: string; signature: string | null };

function keepsItsKeys(host: Host, shown: ShownKeys): boolean {
  if (!host.sign_pubkey) return !host.seal_pubkey || host.seal_pubkey === shown.sealPubkey;
  if (shown.signPubkey !== host.sign_pubkey || (host.seal_pubkey && shown.sealPubkey !== host.seal_pubkey)) return false;
  if (!host.token_id || host.token_id === shown.tokenId) return true;
  return shown.build !== null && shown.signature !== null && verifyEd25519(host.sign_pubkey, buildAttestationMessage(shown.nonce, shown.build), shown.signature);
}

const MAX_SLOTS = 16;

const MOST_HELD = 256;

async function letGoOfHeld(store: NeuronpoolStore, jobs: JobHub, hostId: string, now: number, notify: AbandonNotify, reason: "host_restarted" | "host_removed"): Promise<void> {
  for (const job of await store.jobsHeldBy(hostId)) {
    const failed = await store.updateJob(job.id, { status: "failed", error: reason, completed_at: now }, now, { heldBy: hostId });
    if (!failed) continue;
    await failShadowProbe({ store, job: failed, now, notify });
    await jobs.fail(job.id, reason);
  }
}

function heldJobs(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length <= 80).slice(0, MOST_HELD) : undefined;
}

const slotsFrom = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) ? Math.min(MAX_SLOTS, Math.max(1, value)) : 1);

function countryOf(req: { raw: Request; header: (name: string) => string | undefined }): string | null {
  const cf = (req.raw as Request & { cf?: { country?: string } }).cf;
  return parseCfIpCountry(cf?.country ?? req.header("CF-IPCountry"));
}

async function noteComputer(c: { req: { header: (name: string) => string | undefined } }, store: NeuronpoolStore, host: Host, tokenId: string | null, action: string, now: number): Promise<void> {
  await recordAudit(store, {
    org_id: host.org_id ?? null,
    actor_id: host.account_id,
    action,
    target_type: "host",
    target_id: host.id,
    ip: c.req.header("CF-Connecting-IP") ?? null,
    ua: c.req.header("User-Agent") ?? null,
    meta: { via: "computer", via_id: tokenId },
    ts: now,
  }).catch((error) => log("error", "audit.computer_unwritten", { host_id: host.id, error: String(error) }));
}

const CHECK_IN_AGAIN_MS = 10_000;

export function registerHostsRoutes(app: App, deps: AppDeps) {
  app.get("/v1/hosts", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const computer = await computerToken(store, c.req.header("Authorization"));
    const account = computer?.account ?? ((await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization"))));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const hosts = await store.listHosts(account.id);
    return c.json({
      coordinator_id: COORDINATOR_ID,
      account: computer?.token.org_id ? null : { email: account.email },
      hosts: hosts.map((h) => {
        const reputation = reputationState(h);
        return {
          id: h.id,
          os: h.os,
          hostname: h.hostname,
          name: computerName(h),
          runner: h.runner,
          arch: h.arch ?? null,
          hardware: h.hardware_json ? safeJson(h.hardware_json) : null,
          sign_pubkey: h.sign_pubkey ?? null,
          models: safeJson(h.models_json),
          resident: h.resident_models_json ? safeJson(h.resident_models_json) : [],
          max_concurrency: h.max_concurrency ?? 1,
          sell_idle: h.sell_idle ?? 0,
          revoked_at: h.revoked_at ?? null,
          trust_level: h.trust_level ?? "none",
          reputation: reputation.reputation,
          probation: reputation.probation,
          quarantined: reputation.quarantined,
          unverifiable: h.unverifiable ?? 0,
          online: hostOnline(h.last_heartbeat_at, now),
          paused: h.paused_at != null,
          paused_reason: h.paused_at == null ? null : (h.paused_reason ?? null),
          paused_until: h.paused_at == null ? null : (h.paused_until ?? null),
          last_heartbeat_at: h.last_heartbeat_at,
          created_at: h.created_at,
        };
      }),
    });
  });

  app.patch("/v1/hosts/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const host = await store.getHost(c.req.param("id"));
    if (!host || host.account_id !== account.id || host.revoked_at != null) return c.json({ error: "unknown_host" }, 404);
    const body = await readBody(c);
    if (body.name === undefined) return c.json({ error: "name_required" }, 400);
    const name = givenName(textOf(body, "name"));
    if (name === computerName(host)) c.set("change", null);
    const updated = await store.setHostFields(host.id, { called: name === host.hostname ? "" : name }, now);
    if (!updated) return c.json({ error: "unknown_host" }, 404);
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true, host: { id: updated.id, name: computerName(updated), hostname: updated.hostname } });
  });

  app.post("/v1/hosts/:id/sell-idle", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const host = await store.getHost(c.req.param("id"));
    if (!host || host.account_id !== account.id || host.revoked_at != null) return c.json({ error: "unknown_host" }, 404);
    const body = await readBody(c);
    if (body.sell_idle === undefined) return c.json({ error: "sell_idle_required" }, 400);
    const on = toFlag(body.sell_idle);
    c.set("change", on === (host.sell_idle ?? 0) ? null : { on: on === 1 });
    const updated = await store.setHostFields(host.id, { sell_idle: on }, now);
    if (!updated) return c.json({ error: "unknown_host" }, 404);
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true, host: { id: updated.id, sell_idle: updated.sell_idle ?? 0 } });
  });

  app.post("/v1/hosts/:id/revoke", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const id = c.req.param("id");
    const revoked = await store.revokeHost(id, account.id, now);
    if (!revoked) return c.json({ error: "unknown_host" }, 404);
    await letGoOfHeld(store, c.get("jobs"), id, now, { env: c.env, kv: c.env.STATS_KV }, "host_removed").catch((error) => log("error", "host.let_go_failed", { host_id: id, error: String(error) }));
    await c.get("ring")(id);
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true, id });
  });

  app.post("/v1/host/register", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const opened = await computerToken(store, c.req.header("Authorization"));
    if (!opened) return c.json({ error: "unauthorized" }, 401);
    const { token: tokenRow, account } = opened;
    const body = await readBody(c);
    const given = body.host_id == null || body.host_id === "" ? "" : body.host_id;
    if (given !== "" && (typeof given !== "string" || !HOST_ID.test(given))) return c.json({ error: "invalid_host_id" }, 400);
    const registerId = given as string;
    const existing = registerId ? await store.getHost(registerId) : null;
    if (registerId) {
      if (existing && existing.account_id !== account.id) return c.json({ error: "forbidden" }, 403);
      if (existing && existing.revoked_at != null) {
        return c.json({ error: "host_revoked" }, 403);
      }
    }
    const os = body.os === "macos" || body.os === "windows" || body.os === "linux" ? body.os : "linux";
    const requestedRunner = (textOf(body, "runner") || PHASE0_RUNNER);
    if (!isRunnerId(requestedRunner)) {
      return c.json({ error: "invalid_runtime", message: UNKNOWN_RUNNER_MESSAGE }, 400);
    }
    if (!existing && tokenRow.frozen_at != null) {
      return c.json({ error: "token_frozen", message: "This token keeps its computers running but can no longer add new ones. Make a new company computer token and use that." }, 403);
    }
    const hardware = boundedHardware(body.hardware);
    const arch = hardware?.arch ?? null;
    if (!existing && (await store.countLiveHosts(account.id)) >= computerLimit(c.env)) {
      return c.json({ error: "too_many_computers", message: `This account already has ${computerLimit(c.env)} computers. Remove the ones you no longer use on the Computers page, then start this one again.` }, 409);
    }
    const signPubkey = typeof body.sign_pubkey === "string" ? body.sign_pubkey : null;
    const sealPubkey = typeof body.seal_pubkey === "string" && body.seal_pubkey ? body.seal_pubkey : null;
    if (sealPubkey !== null && !usableSealKey(sealPubkey)) return c.json({ error: "invalid_seal_pubkey" }, 400);
    const buildHash = typeof body.build_hash === "string" ? body.build_hash : null;
    const buildSig = typeof body.build_sig === "string" ? body.build_sig : null;
    const buildNonce = typeof body.build_nonce === "string" ? body.build_nonce : "";
    if (existing && !keepsItsKeys(existing, { signPubkey, sealPubkey, tokenId: tokenRow.id, build: buildHash, nonce: buildNonce, signature: buildSig })) {
      return c.json({ error: "keys_changed", message: "This computer's keys are not the ones it had before. Run neuronpool login on it, then neuronpool serve, and it is added as a new computer." }, 409);
    }
    const trustLevel = await evaluateTrust(store, {
      buildHash,
      nonce: buildNonce,
      signature: buildSig,
      signPubkey,
    });
    const reportedEdr = parseReportedEdr(body.edr);
    const poolId = !existing && typeof body.pool_id === "string" && body.pool_id ? body.pool_id : null;
    if (poolId) {
      const membership = await store.getPoolMembership(poolId, account.id);
      if (!membership) return c.json({ error: "not_pool_member" }, 403);
    }
    const models = boundedModelList(body.models) ?? ["llamacpp"];
    const resident = boundedModelList(body.resident) ?? models;
    const orgId: string | null = tokenRow.org_id ?? null;
    if (orgId) {
      const orgMembership = await store.getOrgMembership(orgId, account.id);
      if (!orgMembership || orgMembership.role === "auditor") return c.json({ error: "not_org_member" }, 403);
    }
    const host = await store.upsertHost({
      id: registerId || randomId(),
      org_id: orgId,
      account_id: account.id,
      os,
      hostname: givenName(body.hostname) || "host",
      runner: requestedRunner,
      models_json: JSON.stringify(models),
      resident_models_json: JSON.stringify(resident),
      hardware_json: hardware ? JSON.stringify(hardware) : null,
      arch,
      sign_pubkey: signPubkey,
      seal_pubkey: sealPubkey,
      trust_level: trustLevel,
      edr_provider: reportedEdr?.provider ?? null,
      edr_device_id: reportedEdr?.device_id ?? null,
      max_concurrency: slotsFrom(body.slots),
      sell_idle: body.sell_idle === undefined ? undefined : toFlag(body.sell_idle),
      country_code: countryOf(c.req),
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    if (host.account_id !== account.id) return c.json({ error: "forbidden" }, 403);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    await store.setHostToken(host.id, tokenRow.id);
    if (existing?.token_id && existing.token_id !== tokenRow.id) await store.retireHostToken(existing.token_id, now);
    if (existing) await letGoOfHeld(store, c.get("jobs"), host.id, now, { env: c.env, kv: c.env.STATS_KV }, "host_restarted");
    else await noteComputer(c, store, host, tokenRow.id, "host.add", now);
    const chosen = existing || poolId || !tokenRow.pool_ids ? [] : (safeJson(tokenRow.pool_ids) as string[]);
    for (const id of chosen) if (await store.getPoolMembership(id, account.id)) await store.addPoolHost(id, host.id, now);
    if (poolId) await store.addPoolHost(poolId, host.id, now);
    await store.setHostLibrary(host.id, body.library === true);
    const edrOutcome = await applyEdrTrust(store, c.env, deps, host, reportedEdr, trustLevel, now);
    return c.json({
      coordinator_id: COORDINATOR_ID,
      host: {
        id: host.id,
        os: host.os,
        hostname: host.hostname,
        runner: host.runner,
        arch: host.arch ?? null,
        sign_pubkey: host.sign_pubkey ?? null,
        trust_level: edrOutcome.tier,
        pool_id: poolId,
      },
    });
  });

  app.post("/v1/host/heartbeat", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const computer = await computerFrom(store, c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const hostId = textOf(body, "host_id");
    const host = await store.getHost(hostId);
    if (!host || !isComputer(computer, host)) return c.json({ error: "unknown_host" }, 404);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    const models = boundedModelList(body.models);
    const modelsJson = models !== undefined ? JSON.stringify(models) : undefined;
    const resident = boundedModelList(body.resident);
    const residentJson = resident !== undefined ? JSON.stringify(resident) : undefined;
    const updated = await store.heartbeat(hostId, now, modelsJson, residentJson, pauseFrom(body, now), countryOf(c.req));
    await store.renewHostLeases(hostId, now, LEASE_MS, heldJobs(body.holding));
    const challenge = await handleHeartbeatChallenge(store, updated ?? host, now);
    return c.json({
      coordinator_id: COORDINATOR_ID,
      ok: true,
      online: hostOnline(updated?.last_heartbeat_at, now),
      last_heartbeat_at: updated?.last_heartbeat_at,
      challenge,
      ...(await libraryAnswer(store, host, body, now)),
    });
  });

  app.post("/v1/host/challenge", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const computer = await computerFrom(store, c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const hostId = textOf(body, "host_id");
    const host = await store.getHost(hostId);
    if (!host || !isComputer(computer, host)) return c.json({ error: "unknown_host" }, 404);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);

    const challengeId = textOf(body, "challenge_id");
    const challenge = await store.getHostChallenge(challengeId);
    if (!challenge || challenge.host_id !== hostId) return c.json({ error: "unknown_challenge" }, 404);
    if (challenge.answered_at != null) return c.json({ error: "already_answered" }, 409);

    const buildHash = typeof body.build_hash === "string" ? body.build_hash : null;
    const signature = typeof body.signature === "string" ? body.signature : null;
    const posture = coercePosture(body.posture);
    const build = buildHash ? await store.getBlessedBuild(buildHash) : null;
    const buildBlessed = !!build && build.revoked_at == null;

    const result = verifyChallengeAnswer({
      nonce: challenge.nonce,
      issuedAt: challenge.issued_at,
      now,
      buildHash,
      posture,
      signature,
      signPubkey: host.sign_pubkey ?? null,
      prevSignPubkey: host.prev_sign_pubkey ?? null,
      prevKeyValidUntil: host.prev_key_valid_until ?? null,
      buildBlessed,
    });

    await store.answerHostChallenge(challengeId, now, result.ok);
    if (!result.ok && result.reason !== "unblessed_build") {
      try {
        await notifyIfChallengeStreak({
          host,
          store,
          now,
          env: c.env,
          kv: c.env.STATS_KV,
        });
      } catch {
      }
    }
    const reportedEdr = parseReportedEdr(body.edr);
    const edrOutcome = await applyEdrTrust(store, c.env, deps, host, reportedEdr, result.tier, now);

    return c.json({
      coordinator_id: COORDINATOR_ID,
      ok: result.ok,
      reason: result.reason,
      trust_level: edrOutcome.tier,
    });
  });

  app.post("/v1/host/keys/rotate", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const computer = await computerFrom(store, c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const hostId = textOf(body, "host_id");
    const host = await store.getHost(hostId);
    if (!host || !isComputer(computer, host)) return c.json({ error: "unknown_host" }, 404);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    const signPubkey = typeof body.sign_pubkey === "string" ? body.sign_pubkey : "";
    const sealPubkey = typeof body.seal_pubkey === "string" ? body.seal_pubkey : "";
    const handoverSig = typeof body.handover_sig === "string" ? body.handover_sig : "";
    if (!signPubkey || !sealPubkey || !handoverSig) return c.json({ error: "missing_fields" }, 400);
    if (!usableSealKey(sealPubkey)) return c.json({ error: "invalid_seal_pubkey" }, 400);
    if (!host.sign_pubkey) return c.json({ error: "missing_keys" }, 400);
    const repeated = host.sign_pubkey === signPubkey && host.seal_pubkey === sealPubkey;
    const message = hostKeyRotateMessage(hostId, signPubkey, sealPubkey);
    if (!repeated && !verifyEd25519(host.sign_pubkey, message, handoverSig)) {
      return c.json({ error: "bad_signature" }, 400);
    }
    const updated = repeated ? host : await store.rotateHostKeys(hostId, { sign_pubkey: signPubkey, seal_pubkey: sealPubkey }, now, HOST_KEY_ROTATION_GRACE_MS);
    if (!repeated) await noteComputer(c, store, host, host.token_id ?? null, "host.keys.rotate", now);
    return c.json({
      coordinator_id: COORDINATOR_ID,
      ok: true,
      host: {
        id: hostId,
        sign_pubkey: updated?.sign_pubkey ?? signPubkey,
        seal_pubkey: updated?.seal_pubkey ?? sealPubkey,
        prev_key_valid_until: updated?.prev_key_valid_until ?? now + HOST_KEY_ROTATION_GRACE_MS,
      },
    });
  });

  app.get("/v1/host/link", async (c) => {
    const links = c.env.COMPUTER_LINK;
    const store = c.get("store");
    const computer = await computerFrom(store, c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const host = await store.getHost(c.req.query("host_id") ?? "");
    if (!host || !isComputer(computer, host)) return c.json({ error: "unknown_host" }, 404);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    if (c.req.header("Upgrade") !== "websocket" || !links) return c.json({ error: "upgrade_required" }, 426);
    return connectComputer(links, host.id, c.req.raw);
  });

  app.post("/v1/host/lease", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const body = await readBody(c);
    const hostId = typeof body.host_id === "string" ? body.host_id : "";
    const [computer, host] = await Promise.all([computerFrom(store, c.req.header("Authorization")), hostId ? store.getHost(hostId) : null]);
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    textOf(body, "host_id");
    if (!host || !isComputer(computer, host)) return c.json({ error: "unknown_host" }, 404);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_LEASE");
    const rl = await rateLimit(binding, host.id, windowSec);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ coordinator_id: COORDINATOR_ID, error: "rate_limited" }, 429);
    }
    if (now - (host.last_heartbeat_at ?? 0) >= CHECK_IN_AGAIN_MS || host.last_heartbeat_at! > now) await store.heartbeat(hostId, now);
    const next = async () => ({ library: await libraryAnswer(store, host, body, now), job: await store.leaseNextJob(hostId, now, LEASE_MS, OFFLINE_AFTER_MS) });
    const [, { library, job }] = await Promise.all([store.renewHostLeases(hostId, now, LEASE_MS, heldJobs(body.holding)), next()]);
    if (!job) return c.json({ coordinator_id: COORDINATOR_ID, job: null, ...library });
    return c.json({
      coordinator_id: COORDINATOR_ID,
      ...library,
      job: {
        id: job.id,
        model: job.model,
        kind: job.kind ?? "chat",
        attempt: job.attempt ?? 0,
        thoughts: true,
        stream: job.stream === 1,
        request: JSON.parse(job.request_json),
        lease_expires_at: job.lease_expires_at,
      },
    });
  });
}
