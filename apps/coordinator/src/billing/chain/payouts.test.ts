import { CASHOUT_MIN_MICROUSD, PAYOUT_USDC_REASON } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { payoutIdempotencyKey, runWeeklyAutoPayouts } from "../auto-payout";
import { hostBalance } from "../metering";
import { MemoryNeuronpoolStore } from "../../storage/memory-store";
import type { StripeHttp } from "../stripe";
import { makeApp, signup } from "../../test-helpers";
import type { Account } from "../../types";
import { runWeeklyUsdcPayouts, usdcPayoutIdempotencyKey } from "./payouts";
import { isEvmAddress, type UsdcRpc } from "./rpc";

type FakeUsdcRpc = UsdcRpc & { calls: Array<{ to: string; amount: number }> };

function fakeUsdcRpc(txHash = `0x${"22".repeat(32)}`): FakeUsdcRpc {
  const calls: Array<{ to: string; amount: number }> = [];
  return {
    calls,
    async transfer(to, amountAtomic) {
      calls.push({ to, amount: amountAtomic });
      return { txHash };
    },
    async blockNumber() {
      return calls.length;
    },
    async outcome() {
      return "paid";
    },
    async findTransfer(_fromBlock, to, amountAtomic) {
      return calls.some((call) => call.to === to && call.amount === amountAtomic) ? txHash : null;
    },
  };
}

const T0 = Date.UTC(2026, 7, 31, 12, 0, 0);
const WALLET = `0x${"ab".repeat(20)}`;

async function seedAccount(
  store: MemoryNeuronpoolStore,
  overrides: Partial<Account> & { email: string },
): Promise<Account> {
  const account = await store.createAccount(overrides.email, "pw", T0);
  return (await store.updateAccount(
    account.id,
    {
      stripe_connect_id: "stripe_connect_id" in overrides ? overrides.stripe_connect_id ?? null : "acct_host",
      connect_payouts_ready: overrides.connect_payouts_ready ?? 1,
      auto_payout: overrides.auto_payout ?? 0,
      usdc_payout: overrides.usdc_payout ?? 0,
      usdc_wallet: overrides.usdc_wallet ?? null,
    },
    T0,
  ))!;
}

async function seedEarn(store: MemoryNeuronpoolStore, accountId: string, amount: number, key: string) {
  await store.insertLedger({
    id: key,
    account_id: accountId,
    amount_microusd: amount,
    reason: "host_earn",
    job_id: null,
    idempotency_key: key,
    created_at: T0,
  });
}

describe("USDC payouts", () => {
  it("rejects an invalid wallet address", () => {
    expect(isEvmAddress(WALLET)).toBe(true);
    expect(isEvmAddress("0x123")).toBe(false);
    expect(isEvmAddress("not-an-address")).toBe(false);
    expect(isEvmAddress("")).toBe(false);
  });

  it("pays opted-in hosts once per week and is idempotent", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "usdc@example.com", usdc_payout: 1, usdc_wallet: WALLET });
    await seedEarn(store, account.id, 32_500_000, "earn-usdc");
    const rpc = fakeUsdcRpc();

    const first = await runWeeklyUsdcPayouts({ store, now: T0, rpc });
    expect(first.paid).toBe(1);
    expect(rpc.calls).toEqual([{ to: WALLET, amount: 32_500_000 }]);
    expect(await hostBalance(store, account.id)).toBe(0);
    const debit = await store.getLedgerByKey(usdcPayoutIdempotencyKey(account.id, T0));
    expect(debit).toMatchObject({ reason: PAYOUT_USDC_REASON, amount_microusd: -32_500_000 });

    const second = await runWeeklyUsdcPayouts({ store, now: T0 + 60_000, rpc });
    expect(second.paid).toBe(0);
    expect(second.considered).toBe(0);
    expect(rpc.calls).toHaveLength(1);
  });

  it("skips RPC when AIR_GAPPED and does not debit", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "gap@example.com", usdc_payout: 1, usdc_wallet: WALLET });
    await seedEarn(store, account.id, CASHOUT_MIN_MICROUSD, "earn-gap");
    const rpc = fakeUsdcRpc();
    const result = await runWeeklyUsdcPayouts({ store, now: T0, env: { AIR_GAPPED: "1" } });
    expect(result.paid).toBe(0);
    expect(result.skipped).toBe(1);
    expect(rpc.calls).toHaveLength(0);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD);
    expect(await store.getLedgerByKey(usdcPayoutIdempotencyKey(account.id, T0))).toBeNull();
  });

  it("does not debit when no Base RPC is configured", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "norpc@example.com", usdc_payout: 1, usdc_wallet: WALLET });
    await seedEarn(store, account.id, CASHOUT_MIN_MICROUSD, "earn-norpc");
    const result = await runWeeklyUsdcPayouts({ store, now: T0, env: {} });
    expect(result.paid).toBe(0);
    expect(result.skipped).toBe(1);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD);
    expect(await store.getLedgerByKey(usdcPayoutIdempotencyKey(account.id, T0))).toBeNull();
  });

  it("leaves the Stripe auto-payout path unchanged", async () => {
    const store = new MemoryNeuronpoolStore();
    const stripe = await seedAccount(store, { email: "stripe@example.com", auto_payout: 1 });
    await seedEarn(store, stripe.id, 32_500_000, "earn-stripe");
    const transfers: string[] = [];
    const stripeHttp: StripeHttp = async (path, init) => {
      if (path !== "/v1/transfers") return new Response("{}", { status: 404 });
      const headers = (init.headers ?? {}) as Record<string, string>;
      transfers.push(headers["Idempotency-Key"] ?? "");
      return new Response(JSON.stringify({ id: "tr_1" }), { status: 200 });
    };
    const paid = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp });
    expect(paid.paid).toBe(1);
    expect(transfers).toEqual([payoutIdempotencyKey(stripe.id, T0)]);
    expect(await hostBalance(store, stripe.id)).toBe(0);
    expect(await store.getLedgerByKey(usdcPayoutIdempotencyKey(stripe.id, T0))).toBeNull();
  });

  it("dashboard toggle rejects a bad address and persists a valid one", async () => {
    const { app, env, store } = makeApp();
    env.CHAIN_RPC_URL = "https://rpc.example.test";
    env.USDC_CONTRACT_ADDRESS = `0x${"cd".repeat(20)}`;
    const { cookie, body } = await signup(app, env, "usdc-ui@example.com");

    const loggedOut = await app.request(
      "/usdc-payout",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `enabled=1&wallet=${WALLET}` },
      env,
    );
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fearnings");

    const bad = await app.request(
      "/usdc-payout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "enabled=1&wallet=nope",
      },
      env,
    );
    expect(bad.headers.get("location")).toBe("/dashboard/earnings?flash=usdc_wallet_invalid");
    expect((await store.getAccountById(body.account.id))?.usdc_payout).toBe(0);

    const ok = await app.request(
      "/usdc-payout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: `enabled=1&wallet=${WALLET}`,
      },
      env,
    );
    expect(ok.headers.get("location")).toBe("/dashboard/earnings?flash=usdc_payout_on");
    expect(await store.getAccountById(body.account.id)).toMatchObject({ usdc_payout: 1, usdc_wallet: WALLET });

    const page = await (
      await app.request("/dashboard/earnings?flash=usdc_payout_on", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)
    ).text();
    expect(page).toContain(WALLET);
    expect(page).not.toContain('<span class="badge">on</span>');
  });
});
