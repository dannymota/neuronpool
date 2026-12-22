import { eachAlone } from "../../cron";
import {
  CASHOUT_MIN_MICROUSD,
  HOST_CASHABLE_LEDGER_REASONS,
  PAYOUT_USDC_REASON,
  PAYOUT_USDC_REVERSE_REASON,
} from "@neuronpool/shared";
import { isPayoutDay, payoutWeekId } from "../auto-payout";
import { randomId } from "../../crypto";
import { isAirGapped, type AirGapEnv } from "../../env";
import { accountFromCookie, readBody, type App, type AppDeps } from "../../http";
import { loginRedirect } from "../../pages/account";
import { creditAccount, hostBalance } from "../metering";
import { notifyPayoutReturned, notifyPayoutSent, type NotifyEnv, type NotifyKv } from "../../notifications/notify";
import { holdPayoutFee, payoutFee, payoutSentKey, returnPayoutFee } from "../payouts";
import { PAYOUT_KEY_PREFIX, type NeuronpoolStore } from "../../storage/store";
import type { Account, Bindings } from "../../types";
import { isEvmAddress, jsonRpcUsdc, RpcRefused, type UsdcRpc } from "./rpc";
import { withAccountLock } from "../../accounts/account-lock-client";

export const USDC_PAYOUT_LIMIT = 50;

export function usdcPayoutIdempotencyKey(accountId: string, now: number): string {
  return `${PAYOUT_KEY_PREFIX.usdc}${accountId}:${payoutWeekId(now)}`;
}

export function usdcPayoutReverseKey(accountId: string, now: number): string {
  return `${usdcPayoutIdempotencyKey(accountId, now)}:reverse`;
}

export type UsdcPayoutDeps = {
  store: NeuronpoolStore;
  now: number;
  feeBps?: number;
  rpc?: UsdcRpc;
  accountLock?: DurableObjectNamespace;
  limit?: number;
  env?: AirGapEnv &
    Partial<Pick<Bindings, "CHAIN_RPC_URL" | "USDC_CONTRACT_ADDRESS" | "CHAIN_FROM_ADDRESS" | "USDC_DESTINATION_ADDRESS">>;
  fetch?: typeof fetch;
  notices?: UsdcNotices;
};

export type UsdcPayoutOutcome = "paid" | "skipped" | "failed" | "unsure";

export type UsdcPayoutResult = Record<UsdcPayoutOutcome, number> & { considered: number };

export type UsdcNotices = { env?: NotifyEnv | null; kv?: NotifyKv | null; fetch?: typeof fetch };

export const USDC_SETTLE_AFTER_MS = 5 * 60 * 1000;
export const USDC_LOST_AFTER_MS = 60 * 60 * 1000;
export const USDC_LOOK_AFTER_MS = 24 * 60 * 60 * 1000;
export const USDC_BEGIN_REASON = "payout_usdc_begin";
export const USDC_TX_REASON = "payout_usdc_tx";

export function usdcPayoutBeginKey(key: string): string {
  return `${key}:begin`;
}

export function usdcPayoutTxKey(key: string): string {
  return `${key}:tx`;
}

export const usdcPayoutsConfigured = (env: UsdcPayoutDeps["env"]): boolean => !isAirGapped(env) && Boolean(env?.CHAIN_RPC_URL?.trim() && env.USDC_CONTRACT_ADDRESS?.trim());

function resolveRpc(deps: UsdcPayoutDeps): UsdcRpc | null {
  if (deps.rpc) return deps.rpc;
  if (isAirGapped(deps.env)) return null;
  const url = deps.env?.CHAIN_RPC_URL?.trim();
  const token = deps.env?.USDC_CONTRACT_ADDRESS?.trim();
  if (url && token) {
    return jsonRpcUsdc({
      url,
      token,
      from: deps.env?.CHAIN_FROM_ADDRESS ?? deps.env?.USDC_DESTINATION_ADDRESS,
      fetch: deps.fetch,
    });
  }
  return null;
}

export async function runWeeklyUsdcPayouts(deps: UsdcPayoutDeps): Promise<UsdcPayoutResult> {
  const limit = deps.limit ?? USDC_PAYOUT_LIMIT;
  if (!isPayoutDay(deps.now)) return { considered: 0, paid: 0, skipped: 0, failed: 0, unsure: 0 };
  const accounts = await deps.store.listPayoutDue("usdc", payoutWeekId(deps.now), CASHOUT_MIN_MICROUSD, limit);
  const result: UsdcPayoutResult = { considered: accounts.length, paid: 0, skipped: 0, failed: 0, unsure: 0 };
  if (isAirGapped(deps.env) && !deps.rpc) {
    result.skipped = accounts.length;
    return result;
  }
  const rpc = resolveRpc(deps);
  const broken = await eachAlone("usdc_payouts", accounts, async (account) => {
    const outcome = await withAccountLock(deps.accountLock, account.id, () =>
      payoutOneAccount({ store: deps.store, account, now: deps.now, feeBps: deps.feeBps ?? 0, rpc, notices: deps.notices }),
    );
    result[outcome] += 1;
  });
  result.failed += broken;
  return result;
}

type Sending = { store: NeuronpoolStore; rpc: UsdcRpc; account: Account; key: string; amount: number; fee: number; now: number; notices?: UsdcNotices };
type Begun = { block: number; to: string; amount: number };

function mark(accountId: string, key: string, reason: string, note: string | null, now: number) {
  return { id: randomId(), account_id: accountId, amount_microusd: 0, reason, job_id: null, idempotency_key: key, created_at: now, note };
}

function begun(note: string | null | undefined): Begun | null {
  try {
    const parsed = JSON.parse(note ?? "") as Partial<Begun>;
    return Number.isSafeInteger(parsed.block) && typeof parsed.to === "string" && Number.isSafeInteger(parsed.amount) ? (parsed as Begun) : null;
  } catch {
    return null;
  }
}

async function returnUsdc(o: Sending): Promise<"returned"> {
  await creditAccount(o.store, o.account.id, o.amount, PAYOUT_USDC_REVERSE_REASON, `${o.key}:reverse`, o.now);
  await returnPayoutFee(o.store, o.key, o.fee, o.now);
  await notifyPayoutReturned({ account: o.account, amount_microusd: o.amount - o.fee, now: o.now, dedupe_id: o.key, ...o.notices }).catch(() => undefined);
  return "returned";
}

async function sendUsdc(o: Sending, wallet: string): Promise<"sending" | "returned" | "unsure"> {
  const block = await o.rpc.blockNumber().catch(() => null);
  if (block === null) return "unsure";
  await o.store.insertLedger(mark(o.account.id, usdcPayoutBeginKey(o.key), USDC_BEGIN_REASON, JSON.stringify({ block, to: wallet, amount: o.amount - o.fee } satisfies Begun), o.now));
  try {
    const { txHash } = await o.rpc.transfer(wallet, o.amount - o.fee);
    await o.store.insertLedger(mark(o.account.id, usdcPayoutTxKey(o.key), USDC_TX_REASON, txHash, o.now));
    return "sending";
  } catch (err) {
    return err instanceof RpcRefused ? returnUsdc(o) : "unsure";
  }
}

async function settleUsdc(o: Sending): Promise<"sent" | "sending" | "returned" | "unsure"> {
  const start = await o.store.getLedgerByKey(usdcPayoutBeginKey(o.key));
  if (!start) {
    const wallet = o.account.usdc_wallet?.trim() ?? "";
    return isEvmAddress(wallet) ? sendUsdc(o, wallet) : returnUsdc(o);
  }
  const sent = begun(start.note);
  if (!sent) return "unsure";
  let hash = (await o.store.getLedgerByKey(usdcPayoutTxKey(o.key)))?.note ?? null;
  if (!hash) {
    const found = await o.rpc.findTransfer(sent.block, sent.to, sent.amount).then(
      (value) => ({ hash: value }),
      () => null,
    );
    if (!found) return "unsure";
    if (!found.hash) return start.created_at > o.now - USDC_LOST_AFTER_MS ? "unsure" : returnUsdc(o);
    await o.store.insertLedger(mark(o.account.id, usdcPayoutTxKey(o.key), USDC_TX_REASON, found.hash, o.now));
    hash = found.hash;
  }
  const outcome = await o.rpc.outcome(hash, sent.to, sent.amount).catch(() => "pending" as const);
  if (outcome === "failed") return returnUsdc(o);
  if (outcome !== "paid") return "unsure";
  await o.store.insertLedger(mark(o.account.id, payoutSentKey(o.key), "cashout_sent", null, o.now));
  await notifyPayoutSent({ account: o.account, amount_microusd: sent.amount, now: o.now, dedupe_id: o.key, ...o.notices }).catch(() => undefined);
  return "sent";
}

export async function finishUsdcPayouts(deps: UsdcPayoutDeps): Promise<{ sent: number; returned: number; unsure: number }> {
  const { store, now } = deps;
  const result = { sent: 0, returned: 0, unsure: 0 };
  const rpc = resolveRpc(deps);
  const stale: string[] = [];
  const stuck = await eachAlone("finish_usdc_payouts", await store.listOpenCashouts(now - USDC_SETTLE_AFTER_MS, deps.limit ?? USDC_PAYOUT_LIMIT, PAYOUT_USDC_REASON), async (entry) => {
    const key = entry.idempotency_key;
    if (!key) return;
    const outcome = !rpc
      ? "unsure"
      : await withAccountLock(deps.accountLock, entry.account_id, async () => {
          if ((await store.getLedgerByKey(payoutSentKey(key))) || (await store.getLedgerByKey(`${key}:reverse`))) return null;
          const account = await store.getAccountById(entry.account_id);
          if (!account) return "unsure";
          return settleUsdc({ store, rpc, account, key, amount: -entry.amount_microusd, fee: await payoutFee(store, key), now, notices: deps.notices });
        });
    if (outcome === "sent" || outcome === "returned") result[outcome] += 1;
    else if (outcome) result.unsure += 1;
    if (outcome && outcome !== "sent" && outcome !== "returned" && entry.created_at < now - USDC_LOOK_AFTER_MS) stale.push(entry.id);
  });
  result.unsure += stuck;
  if (stale.length > 0) throw new Error(`USDC payouts need a look on the chain: ${stale.join(", ")}`);
  return result;
}

async function payoutOneAccount(opts: {
  store: NeuronpoolStore;
  account: Account;
  now: number;
  feeBps: number;
  rpc: UsdcRpc | null;
  notices?: UsdcNotices;
}): Promise<UsdcPayoutOutcome> {
  const { store, account, now, rpc } = opts;
  const key = usdcPayoutIdempotencyKey(account.id, now);
  const existing = await store.getLedgerByKey(key);
  if (existing) return "skipped";
  const wallet = account.usdc_wallet?.trim() ?? "";
  if (!rpc || !isEvmAddress(wallet)) return "skipped";
  const amount = await hostBalance(store, account.id);
  if (amount < CASHOUT_MIN_MICROUSD) return "skipped";

  const inserted = await store.insertLedgerIfBalance(
    {
      id: randomId(),
      account_id: account.id,
      amount_microusd: -amount,
      reason: PAYOUT_USDC_REASON,
      job_id: null,
      idempotency_key: key,
      created_at: now,
    },
    amount,
    HOST_CASHABLE_LEDGER_REASONS,
  );
  if (!inserted) return "skipped";

  const fee = await holdPayoutFee(store, key, amount, opts.feeBps, 1, now);
  const outcome = await sendUsdc({ store, rpc, account, key, amount, fee, now, notices: opts.notices }, wallet);
  return outcome === "sending" ? "paid" : outcome === "returned" ? "failed" : "unsure";
}

export function registerUsdcPayoutRoutes(app: App, deps: AppDeps) {
  app.post("/usdc-payout", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard/earnings"));
    const body = await readBody(c);
    const enabled = body.enabled === "1" || body.enabled === 1 || body.enabled === true;
    const wallet = typeof body.wallet === "string" ? body.wallet.trim() : "";
    if (enabled && !usdcPayoutsConfigured(c.env)) return c.redirect("/dashboard/earnings?flash=usdc_payout_unconfigured");
    if ((enabled || wallet) && !isEvmAddress(wallet)) {
      return c.redirect("/dashboard/earnings?flash=usdc_wallet_invalid");
    }
    c.set("change", { on: enabled, ...(wallet ? { wallet } : {}) });
    await c.get("store").updateAccount(
      account.id,
      {
        usdc_payout: enabled ? 1 : 0,
        ...(enabled ? { auto_payout: 0 } : {}),
        ...(wallet ? { usdc_wallet: wallet } : {}),
      },
      now,
    );
    return c.redirect(`/dashboard/earnings?flash=${!enabled ? "usdc_payout_off" : account.auto_payout === 1 ? "usdc_payout_instead" : "usdc_payout_on"}`);
  });
}
