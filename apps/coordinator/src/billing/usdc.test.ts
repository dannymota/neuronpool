import { BUYER_LEDGER_REASONS, USDC_LEDGER_REASON } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { buyerBalance } from "./metering";
import { json, makeApp, signup } from "../test-helpers";
import {
  applyUsdcDeposit,
  buildOnrampUrl,
  isBaseTxHash,
  parseUsdcWebhook,
  USDC_LEDGER_REASON as MODULE_REASON,
  usdcLedgerKey,
} from "./usdc";

const TX = "0x" + "ab".repeat(32);
const TX2 = "0x" + "cd".repeat(32);
const SECRET = "usdc_webhook_test_secret";

function canonical(accountId: string, overrides: Record<string, unknown> = {}) {
  return {
    tx_hash: TX,
    account_id: accountId,
    amount_usdc: 10,
    chain: "base",
    asset: "usdc",
    status: "confirmed",
    ...overrides,
  };
}

describe("USDC onramp webhook", () => {
  it("treats credit_usdc as a spendable buyer ledger reason", () => {
    expect(USDC_LEDGER_REASON).toBe("credit_usdc");
    expect(MODULE_REASON).toBe("credit_usdc");
    expect(BUYER_LEDGER_REASONS).toContain("credit_usdc");
    expect(isBaseTxHash(TX)).toBe(true);
    expect(isBaseTxHash("0xabc")).toBe(false);
    expect(usdcLedgerKey("0x" + "AB".repeat(32))).toBe(`usdc:${TX}`);
  });

  it("rejects an unverified webhook and does not credit", async () => {
    const { app, env, store } = makeApp();
    env.USDC_ONRAMP_WEBHOOK_SECRET = SECRET;
    const { body } = await signup(app, env, "usdc-unauth@example.com");

    const missing = await app.request(
      "/webhooks/usdc",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(canonical(body.account.id)) },
      env,
    );
    expect(missing.status).toBe(401);
    expect(await json(missing)).toMatchObject({ error: "unauthorized" });

    const wrong = await app.request(
      "/webhooks/usdc",
      {
        method: "POST",
        headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
        body: JSON.stringify(canonical(body.account.id)),
      },
      env,
    );
    expect(wrong.status).toBe(401);
    expect(await store.getUsdcDeposit(TX)).toBeNull();
    expect(await buyerBalance(store, body.account.id)).toBe(0);
  });

  it("503s when the webhook secret is unset", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/webhooks/usdc",
      { method: "POST", headers: { Authorization: "Bearer x", "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "webhook_unconfigured" });
  });

  it("credits credit_usdc once per on-chain tx hash (idempotent)", async () => {
    const { app, env, store } = makeApp();
    env.USDC_ONRAMP_WEBHOOK_SECRET = SECRET;
    const { body } = await signup(app, env, "usdc-once@example.com");
    const payload = JSON.stringify(canonical(body.account.id));
    const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };

    const first = await app.request("/webhooks/usdc", { method: "POST", headers, body: payload }, env);
    expect(first.status).toBe(200);
    expect(await json(first)).toEqual({ applied: true, reason: "credited" });
    expect(await buyerBalance(store, body.account.id)).toBe(10_000_000);
    expect(await store.getBalance(body.account.id, ["credit_usdc"])).toBe(10_000_000);
    expect(await store.getLedgerByKey(usdcLedgerKey(TX))).toMatchObject({
      reason: "credit_usdc",
      amount_microusd: 10_000_000,
      account_id: body.account.id,
    });

    const replay = await app.request("/webhooks/usdc", { method: "POST", headers, body: payload }, env);
    expect(replay.status).toBe(200);
    expect(await json(replay)).toEqual({ applied: false, reason: "duplicate_tx" });
    expect(await buyerBalance(store, body.account.id)).toBe(10_000_000);

    const mixedCase = await app.request(
      "/webhooks/usdc",
      { method: "POST", headers, body: JSON.stringify(canonical(body.account.id, { tx_hash: TX.toUpperCase() })) },
      env,
    );
    expect(await json(mixedCase)).toEqual({ applied: false, reason: "duplicate_tx" });
    expect(await buyerBalance(store, body.account.id)).toBe(10_000_000);

    const second = await app.request(
      "/webhooks/usdc",
      { method: "POST", headers, body: JSON.stringify(canonical(body.account.id, { tx_hash: TX2, amount_usdc: 5 })) },
      env,
    );
    expect(await json(second)).toEqual({ applied: true, reason: "credited" });
    expect(await buyerBalance(store, body.account.id)).toBe(15_000_000);
  });

  it("maps Coinbase Onramp and Transak payloads onto the canonical contract", () => {
    const coinbase = parseUsdcWebhook({
      eventType: "onramp.transaction.success",
      data: {
        txHash: TX,
        partnerUserRef: "acct_cb",
        purchaseAmount: { value: "10.00", currency: "USDC" },
        purchaseCurrency: "USDC",
        purchaseNetwork: "base",
        status: "ONRAMP_TRANSACTION_STATUS_SUCCESS",
      },
    });
    expect(coinbase).toMatchObject({
      tx_hash: TX,
      account_id: "acct_cb",
      amount_microusd: 10_000_000,
      chain: "base",
      asset: "usdc",
      confirmed: true,
      provider: "coinbase",
    });

    const transak = parseUsdcWebhook({
      eventID: "ORDER_COMPLETED",
      webhookData: {
        transactionHash: TX2,
        partnerOrderId: "acct_tk",
        cryptoAmount: 2.5,
        network: "base",
        cryptoCurrency: "USDC",
      },
    });
    expect(transak).toMatchObject({
      tx_hash: TX2,
      account_id: "acct_tk",
      amount_microusd: 2_500_000,
      confirmed: true,
      provider: "transak",
    });

    const pending = parseUsdcWebhook({
      tx_hash: TX,
      account_id: "acct",
      amount_microusd: 1_000_000,
      status: "pending",
    });
    expect(pending).toMatchObject({ confirmed: false });
    expect(parseUsdcWebhook({ tx_hash: "nope", account_id: "a", amount_microusd: 1 })).toEqual({
      error: "invalid_tx_hash",
    });
  });

  it("does not credit a pending webhook and 400s a bad tx hash", async () => {
    const { app, env, store } = makeApp();
    env.USDC_ONRAMP_WEBHOOK_SECRET = SECRET;
    const { body } = await signup(app, env, "usdc-pending@example.com");
    const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };

    const pending = await app.request(
      "/webhooks/usdc",
      { method: "POST", headers, body: JSON.stringify(canonical(body.account.id, { status: "pending" })) },
      env,
    );
    expect(pending.status).toBe(200);
    expect(await json(pending)).toEqual({ applied: false, reason: "not_confirmed" });
    expect(await buyerBalance(store, body.account.id)).toBe(0);

    const bad = await app.request(
      "/webhooks/usdc",
      { method: "POST", headers, body: JSON.stringify(canonical(body.account.id, { tx_hash: "0xdead" })) },
      env,
    );
    expect(bad.status).toBe(400);
    expect(await json(bad)).toMatchObject({ error: "invalid_tx_hash" });
  });

  it("lets a credit_usdc balance cover a buyer reserve (spendable)", async () => {
    const { store } = makeApp();
    const account = await store.createAccount("usdc-spend@example.com", "hash", 1);
    const parsed = parseUsdcWebhook(canonical(account.id));
    if ("error" in parsed) throw new Error(parsed.error);
    const result = await applyUsdcDeposit(store, parsed, "{}", 2);
    expect(result).toEqual({ applied: true, reason: "credited" });
    expect(await buyerBalance(store, account.id)).toBe(10_000_000);
    const reserved = await store.insertLedgerIfBalance(
      {
        id: "r1",
        account_id: account.id,
        amount_microusd: -4_000_000,
        reason: "reserve",
        job_id: "j1",
        idempotency_key: "job:j1:reserve",
        created_at: 3,
      },
      4_000_000,
      BUYER_LEDGER_REASONS,
    );
    expect(reserved).toBe(true);
    expect(await buyerBalance(store, account.id)).toBe(6_000_000);
  });

  it("GET /usdc/onramp redirects to the hosted widget using config (no secrets in the URL)", async () => {
    const { app, env } = makeApp();
    const { cookie, body } = await signup(app, env, "usdc-start@example.com");
    env.USDC_ONRAMP_URL = "https://onramp.test/buy?user={account_id}";

    const loggedOut = await app.request("/usdc/onramp", {}, env);
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/login?next=%2Fusdc%2Fonramp");

    const resumed = await app.request("/login?next=/usdc/onramp", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(resumed.status).toBe(302);
    expect(resumed.headers.get("location")).toBe("/usdc/onramp");

    const started = await app.request("/usdc/onramp", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(started.status).toBe(302);
    const loc = started.headers.get("location") ?? "";
    expect(loc).toContain("onramp.test/buy");
    expect(loc).toContain(encodeURIComponent(body.account.id));
    expect(loc).not.toContain(SECRET);
    expect(loc).not.toContain("webhook");

    const built = buildOnrampUrl(
      {
        APP_URL: "https://neuronpool.example.test",
        USDC_ONRAMP_APP_ID: "app_public",
        USDC_DESTINATION_ADDRESS: "0x" + "11".repeat(20),
      },
      body.account.id,
    );
    expect(built).toContain("pay.coinbase.com/buy");
    expect(built).toContain("appId=app_public");
    expect(built).toContain("defaultNetwork=base");
    expect(built).toContain("defaultAsset=USDC");
    expect(built).toContain(body.account.id);
    expect(built).not.toMatch(/sk_|whsec|secret/i);
  });

  it("GET /usdc/onramp flashes when the hosted widget is unconfigured", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "usdc-noconfig@example.com");
    const res = await app.request("/usdc/onramp", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/usage?flash=usdc_unconfigured");
  });
});

describe("USDC webhook on-chain verification", () => {
  it("credits only what the Base receipt shows moving to the deposit address", async () => {
    const { createApp } = await import("../app");
    const { MemoryNeuronpoolStore } = await import("../storage/memory-store");
    const { MemoryJobHub } = await import("../jobs/job-hub");
    const { keccak_256 } = await import("@noble/hashes/sha3.js");
    const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const DEST = "0x" + "12".repeat(20);
    const topic = "0x" + toHex(keccak_256(new TextEncoder().encode("Transfer(address,address,uint256)")));
    const receipts: Record<string, unknown> = {
      [TX]: {
        status: "0x1",
        logs: [{ address: USDC, topics: [topic, "0x" + "00".repeat(32), "0x" + DEST.slice(2).padStart(64, "0")], data: "0x" + (10_000_000).toString(16) }],
      },
      [TX2]: {
        status: "0x1",
        logs: [{ address: USDC, topics: [topic, "0x" + "00".repeat(32), "0x" + DEST.slice(2).padStart(64, "0")], data: "0x" + (5_000_000).toString(16) }],
      },
    };
    const chainFetch = (async (_url: string, init?: RequestInit) => {
      const { params } = JSON.parse(String(init?.body)) as { params: string[] };
      return Response.json({ result: receipts[params[0]!] ?? null });
    }) as typeof fetch;
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub(), chainFetch });
    const { testEnv } = await import("../test-helpers");
    const env = testEnv({
      USDC_ONRAMP_WEBHOOK_SECRET: SECRET,
      CHAIN_RPC_URL: "https://base.example.test",
      USDC_CONTRACT_ADDRESS: USDC,
      USDC_DESTINATION_ADDRESS: DEST,
    });
    const { body } = await signup(app, env, "chain@example.com");
    const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };
    const post = (payload: unknown) => app.request("/webhooks/usdc", { method: "POST", headers, body: JSON.stringify(payload) }, env);

    const ok = await post(canonical(body.account.id));
    expect(await json(ok)).toEqual({ applied: true, reason: "credited" });
    const short = await post(canonical(body.account.id, { tx_hash: TX2, amount_usdc: 10 }));
    expect(short.status).toBe(409);
    expect(await json(short)).toMatchObject({ reason: "amount_mismatch" });
    const missing = await post(canonical(body.account.id, { tx_hash: "0x" + "ef".repeat(32) }));
    expect(missing.status).toBe(409);
    expect(await buyerBalance(store, body.account.id)).toBe(10_000_000);
  });
});
