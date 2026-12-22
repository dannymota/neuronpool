import { CASHOUT_MIN_MICROUSD, HOST_EARN_FORFEIT_REASON, HOST_FORFEIT_REASON } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_DELETION_FORFEIT_NOTE,
  ACCOUNT_DELETION_GRACE_MS,
  ACCOUNT_DELETION_HELD_FORFEIT_NOTE,
  anonymizedAccountEmail,
  deletionEarningsCheck,
  deletionForfeitKey,
  finalizeAccountDeletion,
  forfeitDeletedAccountEarnings,
  runAccountDeletionTick,
  scheduleAccountDeletion,
} from "./account-deletion";
import { sha256Hex } from "../crypto";
import { buyerBalance, hostBalance, hostHeldBalance } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";
import type { Job, LedgerEntry } from "../types";

const NOW = 1_700_000_000_000;
const SECRET_PROMPT = "SECRET_PROMPT_DO_NOT_EXPORT";
const SECRET_RESPONSE = "SECRET_RESPONSE_DO_NOT_EXPORT";

function cookieHeaders(cookie: string, extra: Record<string, string> = {}) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", ...extra };
}

function completedJob(overrides: Partial<Job>): Job {
  return {
    id: "job",
    buyer_account_id: "acct",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: SECRET_PROMPT }] }),
    result_json: JSON.stringify({ choices: [{ message: { content: SECRET_RESPONSE } }] }),
    error: null,
    prompt_tokens: 10,
    completion_tokens: 20,
    gross_microusd: 500,
    lease_expires_at: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: NOW,
    ...overrides,
  };
}

describe("GET /v1/account/export + POST /v1/account/delete", () => {
  it("requires a session cookie (not an API key) on both routes", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "acct-auth@example.com");
    const minted = await json<{ key: string }>(
      await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: "{}" }, env),
    );

    expect((await app.request("/v1/account/export", {}, env)).status).toBe(401);
    expect((await app.request("/v1/account/delete", { method: "POST" }, env)).status).toBe(401);

    const asKey = { Authorization: `Bearer ${minted.key}` };
    expect((await app.request("/v1/account/export", { headers: asKey }, env)).status).toBe(401);
    expect((await app.request("/v1/account/delete", { method: "POST", headers: asKey }, env)).status).toBe(401);
  });

  it("browser export and delete bounce to settings after sign-in, not JSON 401", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const exportHtml = await app.request("/v1/account/export", { headers: { Accept: "text/html" } }, env);
    expect(exportHtml.status).toBe(302);
    expect(exportHtml.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fsettings");

    const deleteForm = await app.request(
      "/v1/account/delete",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" },
      env,
    );
    expect(deleteForm.status).toBe(302);
    expect(deleteForm.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fsettings");

    expect((await app.request("/v1/account/export", { headers: { Accept: "application/json" } }, env)).status).toBe(401);
  });

  it("exports only the caller's profile, key ids, usage, ledger, and pools — never another tenant or prompt/response", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const a = await signup(app, env, "exporter@example.com");
    const b = await signup(app, env, "other-tenant@example.com");

    const keyA = await json<{ id: string; key: string }>(
      await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "mine" }) }, env),
    );
    await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(b.cookie), body: JSON.stringify({ name: "theirs" }) }, env);

    const poolARes = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "A-pool" }) }, env);
    const poolBRes = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(b.cookie), body: JSON.stringify({ name: "B-secret-pool" }) }, env);
    expect(poolARes.status).toBe(201);
    expect(poolBRes.status).toBe(201);
    const poolA = (await json<{ pool: { id: string; name: string } }>(poolARes)).pool;
    const poolB = (await json<{ pool: { id: string; name: string } }>(poolBRes)).pool;

    await store.insertLedger({
      id: "led_a",
      account_id: a.body.account.id,
      amount_microusd: 5_000_000,
      reason: "credit_pack",
      job_id: null,
      idempotency_key: "export-a",
      created_at: NOW,
    });
    await store.insertLedger({
      id: "led_b",
      account_id: b.body.account.id,
      amount_microusd: 9_999_999,
      reason: "credit_pack",
      job_id: null,
      idempotency_key: "export-b",
      created_at: NOW,
    });
    await store.upsertHost({
      id: "host_a",
      account_id: a.body.account.id,
      os: "linux",
      hostname: "a-box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.upsertHost({
      id: "host_b",
      account_id: b.body.account.id,
      os: "linux",
      hostname: "b-secret-host",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.createJob(
      completedJob({
        id: "job_a",
        buyer_account_id: a.body.account.id,
        host_id: "host_a",
      }),
    );
    await store.createJob(
      completedJob({
        id: "job_b",
        buyer_account_id: b.body.account.id,
        host_id: "host_b",
        prompt_tokens: 111,
        gross_microusd: 777,
      }),
    );

    const res = await app.request("/v1/account/export", { headers: cookieHeaders(a.cookie) }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("neuronpool-account-export.json");
    const payload = await json<{
      exported_at: number;
      account: { id: string; email: string };
      keys: Array<{ id: string }>;
      hosts: Array<{ id: string; hostname: string }>;
      pools: Array<{ id: string; name: string }>;
      usage: { jobs: number };
      jobs: Array<{ id: string }>;
      ledger: Array<{ id: string; amount_microusd: number }>;
    }>(res);
    const raw = JSON.stringify(payload);

    expect(payload.exported_at).toBe(NOW);
    expect(payload.account).toMatchObject({ id: a.body.account.id, email: "exporter@example.com" });
    expect(payload.keys.map((k) => k.id)).toContain(keyA.id);
    expect(payload.hosts.map((h) => h.id)).toEqual(["host_a"]);
    expect(payload.pools.map((p) => p.id)).toEqual([poolA.id]);
    expect(payload.jobs.map((j) => j.id)).toEqual(["job_a"]);
    expect(payload.ledger.map((e) => e.id)).toEqual(["led_a"]);
    expect(payload.usage.jobs).toBe(1);

    expect(raw).not.toContain("other-tenant@example.com");
    expect(raw).not.toContain("B-secret-pool");
    expect(raw).not.toContain(poolB.id);
    expect(raw).not.toContain("b-secret-host");
    expect(raw).not.toContain("led_b");
    expect(raw).not.toContain("job_b");
    expect(raw).not.toContain(SECRET_PROMPT);
    expect(raw).not.toContain(SECRET_RESPONSE);
    expect(raw).not.toContain("request_json");
    expect(raw).not.toContain("result_json");
    expect(raw).not.toContain("password_hash");
    expect(raw).not.toContain("key_hash");
    expect(raw).not.toContain("token_hash");
    expect(raw).not.toMatch(/sk-neuronpool-[A-Za-z0-9]{8,}/);

    const roundTrip = JSON.parse(raw) as typeof payload;
    expect(roundTrip).toEqual(payload);
  });

  it("schedules deletion idempotently, revokes access, and leaves ledger totals unchanged after finalize", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const a = await signup(app, env, "deleteme@example.com");
    const b = await signup(app, env, "survivor@example.com");

    const minted = await json<{ id: string; key: string }>(
      await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(a.cookie), body: "{}" }, env),
    );
    const token = await json<{ id: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers: cookieHeaders(a.cookie) }, env),
    );
    await store.upsertHost({
      id: "host_del",
      account_id: a.body.account.id,
      os: "linux",
      hostname: "doomed",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    const poolRes = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "Doomed" }) }, env);
    expect(poolRes.status).toBe(201);
    const pool = (await json<{ pool: { id: string } }>(poolRes)).pool;
    const bKey = await json<{ id: string; key: string }>(
      await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(b.cookie), body: "{}" }, env),
    );
    await store.insertLedger({
      id: "led_del",
      account_id: a.body.account.id,
      amount_microusd: 4_000_000,
      reason: "credit_pack",
      job_id: null,
      idempotency_key: "del-credit",
      created_at: NOW,
    });
    const before = await store.getBalance(a.body.account.id);

    const first = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(a.cookie), body: "{}" }, env);
    expect(first.status).toBe(200);
    const scheduled = await json<{
      status: string;
      deletion_requested_at: number;
      deletion_finalize_at: number;
    }>(first);
    expect(scheduled.status).toBe("scheduled");
    expect(scheduled.deletion_requested_at).toBe(NOW);
    expect(scheduled.deletion_finalize_at).toBe(NOW + ACCOUNT_DELETION_GRACE_MS);

    const again = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(a.cookie), body: "{}" }, env);
    expect(again.status).toBe(401);

    const session = await store.createSession(a.body.account.id, NOW, 60_000);
    const second = await app.request(
      "/v1/account/delete",
      { method: "POST", headers: cookieHeaders(session.id), body: "{}" },
      env,
    );
    expect(second.status).toBe(401);

    const stub = await store.getAccountById(a.body.account.id);
    expect(stub?.email).toBe(anonymizedAccountEmail(a.body.account.id));
    expect(await store.getAccountByEmail("deleteme@example.com")).toBeNull();
    expect((await store.listApiKeys(a.body.account.id)).find((k) => k.id === minted.id)?.revoked_at).toBe(NOW);
    expect(await store.findApiKeyByHash(await sha256Hex(minted.key))).toBeNull();
    expect((await store.listHostTokens(a.body.account.id)).find((t) => t.id === token.id)?.revoked_at).toBe(NOW);
    expect((await store.getHost("host_del"))?.revoked_at).toBe(NOW);
    expect(await store.getPoolMembership(pool.id, a.body.account.id)).not.toBeNull();

    expect(await finalizeAccountDeletion(store, a.body.account.id, NOW + ACCOUNT_DELETION_GRACE_MS - 1)).toBe(false);
    expect(await store.getPoolMembership(pool.id, a.body.account.id)).not.toBeNull();

    expect(await runAccountDeletionTick({ store, now: NOW + ACCOUNT_DELETION_GRACE_MS })).toBe(1);
    expect(await runAccountDeletionTick({ store, now: NOW + ACCOUNT_DELETION_GRACE_MS })).toBe(0);

    const finalized = await store.getAccountById(a.body.account.id);
    expect(finalized?.deletion_finalized_at).toBe(NOW + ACCOUNT_DELETION_GRACE_MS);
    expect(finalized?.stripe_customer_id).toBeNull();
    expect(await store.getPoolMembership(pool.id, a.body.account.id)).toBeNull();
    expect(await store.getBalance(a.body.account.id)).toBe(before);
    expect((await store.listLedger(a.body.account.id)).map((e) => e.amount_microusd)).toEqual([4_000_000]);

    expect(await store.getAccountById(b.body.account.id)).toMatchObject({ email: "survivor@example.com" });
    expect((await store.listApiKeys(b.body.account.id)).find((k) => k.id === bKey.id)?.revoked_at).toBeNull();
    const bUsage = await app.request("/v1/usage", { headers: { Authorization: `Bearer ${bKey.key}` } }, env);
    expect(bUsage.status).toBe(200);

    const reuse = await signup(app, env, "deleteme@example.com");
    expect(reuse.res.status).toBe(200);
    expect(reuse.body.account.id).not.toBe(a.body.account.id);
  });

  it("rejects a cross-site cookie POST and confirms a dashboard form delete", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "csrf-del@example.com");
    const cross = await app.request(
      "/v1/account/delete",
      {
        method: "POST",
        headers: cookieHeaders(cookie, { Origin: "https://evil.example" }),
        body: "{}",
      },
      env,
    );
    expect(cross.status).toBe(403);

    const form = await app.request(
      "/v1/account/delete",
      {
        method: "POST",
        headers: {
          Cookie: `neuronpool_session=${cookie}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "",
      },
      env,
    );
    expect(form.status).toBe(200);
    expect(form.headers.get("cache-control")).toMatch(/no-store/i);
    const page = await form.text();
    expect(page).not.toContain("deletion_requested_at");
    expect(page).not.toContain("deletion_finalize_at");
    expect(page).not.toContain('action="/login"');
    expect(form.headers.get("location")).toBeNull();
  });
});

describe("scheduleAccountDeletion", () => {
  it("is a no-op for an unknown account", async () => {
    const { store } = makeApp();
    expect(await scheduleAccountDeletion(store, "missing", NOW)).toBeNull();
  });
});

function ledgerRow(overrides: Partial<LedgerEntry> & Pick<LedgerEntry, "account_id" | "amount_microusd" | "reason" | "idempotency_key">): LedgerEntry {
  return { id: `led_${overrides.idempotency_key}`, job_id: null, created_at: NOW, ...overrides };
}

describe("deletion and host earnings", () => {
  it("deletionEarningsCheck flips to cashable exactly at CASHOUT_MIN", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body } = await signup(app, env, "boundary@example.com");
    const id = body.account.id;
    expect(await deletionEarningsCheck(store, { id, stripe_connect_id: "acct_test", connect_payouts_ready: 1, usdc_wallet: null }, { stripe: true, usdc: false })).toEqual({ released_microusd: 0, cashable: false });
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: CASHOUT_MIN_MICROUSD - 1, reason: "host_earn", idempotency_key: "b-earn" }));
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: CASHOUT_MIN_MICROUSD, reason: "host_earn_held", idempotency_key: "b-held" }));
    expect(await deletionEarningsCheck(store, { id, stripe_connect_id: "acct_test", connect_payouts_ready: 1, usdc_wallet: null }, { stripe: true, usdc: false })).toEqual({ released_microusd: CASHOUT_MIN_MICROUSD - 1, cashable: false });
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: 1, reason: "host_earn", idempotency_key: "b-earn-2" }));
    expect(await deletionEarningsCheck(store, { id, stripe_connect_id: "acct_test", connect_payouts_ready: 1, usdc_wallet: null }, { stripe: true, usdc: false })).toEqual({ released_microusd: CASHOUT_MIN_MICROUSD, cashable: true });
  });

  it("refuses deletion with 409 earnings_pending (JSON) / a privacy-card flash (HTML) while released earnings are cashable", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "cashable@example.com");
    const id = body.account.id;
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: CASHOUT_MIN_MICROUSD, reason: "host_earn", idempotency_key: "cashable-earn" }));
    env.STRIPE_SECRET_KEY = "sk_test_sim";
    await store.updateAccount(id, { stripe_connect_id: "acct_sim", connect_payouts_ready: 1 }, NOW);

    const refused = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(cookie), body: "{}" }, env);
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({
      error: "earnings_pending",
      released_microusd: CASHOUT_MIN_MICROUSD,
      cashout_min_microusd: CASHOUT_MIN_MICROUSD,
    });
    const untouched = await store.getAccountById(id);
    expect(untouched?.deletion_requested_at ?? null).toBeNull();
    expect(untouched?.email).toBe("cashable@example.com");
    const me = await json<{ account: { id: string } | null }>(
      await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(me.account?.id).toBe(id);

    const form = await app.request(
      "/v1/account/delete",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "",
      },
      env,
    );
    expect(form.status).toBe(302);
    expect(form.headers.get("location")).toBe("/dashboard/settings?flash=earnings_pending");

    const ok = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ forfeit: true }) }, env);
    expect(ok.status).toBe(200);
    expect((await json<{ status: string }>(ok)).status).toBe("scheduled");

    const stuck = await signup(app, env, "nowhere-to-pay@example.com");
    await store.insertLedger(ledgerRow({ account_id: stuck.body.account.id, amount_microusd: CASHOUT_MIN_MICROUSD * 2, reason: "host_earn", idempotency_key: "stuck-earn" }));
    const free = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(stuck.cookie), body: "{}" }, env);
    expect(free.status).toBe(200);
  });

  it("finalize writes explicit forfeit rows for sub-minimum released and still-held earnings, idempotently", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "forfeit@example.com");
    const id = body.account.id;
    const finalizeAt = NOW + ACCOUNT_DELETION_GRACE_MS;
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: 4_000_000, reason: "host_earn", idempotency_key: "f-earn" }));
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: 1_500_000, reason: "host_earn_held", idempotency_key: "f-held" }));
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: 2_000_000, reason: "credit_pack", idempotency_key: "f-credit" }));
    expect(await hostBalance(store, id)).toBe(4_000_000);

    const res = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(cookie), body: "{}" }, env);
    expect(res.status).toBe(200);
    expect(await hostBalance(store, id)).toBe(4_000_000);
    expect(await finalizeAccountDeletion(store, id, finalizeAt - 1)).toBe(false);
    expect((await store.listLedger(id)).some((e) => e.reason === HOST_EARN_FORFEIT_REASON)).toBe(false);

    expect(await runAccountDeletionTick({ store, now: finalizeAt })).toBe(1);
    const ledger = await store.listLedger(id);
    expect(ledger.find((e) => e.reason === HOST_EARN_FORFEIT_REASON)).toMatchObject({
      account_id: id,
      amount_microusd: -4_000_000,
      job_id: null,
      idempotency_key: deletionForfeitKey(id),
      created_at: finalizeAt,
      note: ACCOUNT_DELETION_FORFEIT_NOTE,
    });
    expect(ledger.find((e) => e.reason === HOST_FORFEIT_REASON)).toMatchObject({
      amount_microusd: -1_500_000,
      idempotency_key: `held:${ledger.find((e) => e.reason === "host_earn_held")!.id}:earn`,
      note: ACCOUNT_DELETION_HELD_FORFEIT_NOTE,
    });
    expect(await hostBalance(store, id)).toBe(0);
    expect(await hostHeldBalance(store, id)).toBe(0);
    expect(await buyerBalance(store, id)).toBe(2_000_000);
    expect(ledger.filter((e) => e.reason === "host_earn").map((e) => e.amount_microusd)).toEqual([4_000_000]);
    expect((await store.getAccountById(id))?.deletion_finalized_at).toBe(finalizeAt);

    expect(await runAccountDeletionTick({ store, now: finalizeAt + 1 })).toBe(0);
    expect(await forfeitDeletedAccountEarnings(store, id, finalizeAt + 1)).toEqual({
      released_forfeited: 4_000_000,
      held_forfeited: 1_500_000,
    });
    expect((await store.listLedger(id)).filter((e) => e.reason === HOST_EARN_FORFEIT_REASON)).toHaveLength(1);
    expect((await store.listLedger(id)).filter((e) => e.reason === HOST_FORFEIT_REASON)).toHaveLength(1);
    expect(await hostBalance(store, id)).toBe(0);
  });

  it("a prepaid-only account deletes and finalizes with no forfeit row and an unchanged balance", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "prepaid-only@example.com");
    const id = body.account.id;
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: 25_000_000, reason: "credit_pack", idempotency_key: "p-credit" }));
    await store.insertLedger(ledgerRow({ account_id: id, amount_microusd: -500, reason: "inference", idempotency_key: "p-spend", job_id: "job_p" }));
    const before = await store.getBalance(id);
    expect(await deletionEarningsCheck(store, { id, stripe_connect_id: "acct_test", connect_payouts_ready: 1, usdc_wallet: null }, { stripe: true, usdc: false })).toEqual({ released_microusd: 0, cashable: false });

    const res = await app.request("/v1/account/delete", { method: "POST", headers: cookieHeaders(cookie), body: "{}" }, env);
    expect(res.status).toBe(200);
    expect((await json<{ status: string }>(res)).status).toBe("scheduled");
    expect(await runAccountDeletionTick({ store, now: NOW + ACCOUNT_DELETION_GRACE_MS })).toBe(1);

    const ledger = await store.listLedger(id);
    expect(ledger.map((e) => e.reason).sort()).toEqual(["credit_pack", "inference"]);
    expect(await store.getBalance(id)).toBe(before);
    expect(await forfeitDeletedAccountEarnings(store, id, NOW + ACCOUNT_DELETION_GRACE_MS)).toEqual({
      released_forfeited: 0,
      held_forfeited: 0,
    });
    expect((await store.listLedger(id)).map((e) => e.reason).sort()).toEqual(["credit_pack", "inference"]);
  });
});
