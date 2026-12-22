import { USD_MICRO, USDC_LEDGER_REASON } from "@neuronpool/shared";
import { timingSafeEqual } from "../crypto";
import { accountFromCookie, type App, type AppDeps } from "../http";
import { loginRedirect } from "../pages/account";
import { creditAccount } from "./metering";
import { erc20TransferredTo } from "./chain/rpc";
import { isAirGapped } from "../env";
import type { NeuronpoolStore } from "../storage/store";
import type { UsdcDeposit } from "../types";

export { USDC_LEDGER_REASON };
export const USDC_CHAIN = "base";
export const USDC_ASSET = "usdc";

const encoder = new TextEncoder();

const CONFIRMED = new Set([
  "confirmed",
  "success",
  "completed",
  "paid",
  "onramp.transaction.success",
  "onramp_transaction_status_success",
  "onramp_order_status_completed",
  "order_completed",
]);

export function usdcLedgerKey(txHash: string): string {
  return `usdc:${normalizeTxHash(txHash)}`;
}

export function normalizeTxHash(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isBaseTxHash(raw: string): boolean {
  return /^0x[0-9a-f]{64}$/.test(normalizeTxHash(raw));
}

export function verifyUsdcBearer(header: string | undefined, secret: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  return timingSafeEqual(encoder.encode(presented), encoder.encode(secret));
}

export type NormalizedUsdc = {
  tx_hash: string;
  account_id: string;
  amount_microusd: number;
  chain: string;
  asset: string;
  status: string;
  provider: string;
  confirmed: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function pickString(...candidates: unknown[]): string {
  for (const c of candidates) {
    const s = str(c);
    if (s) return s;
  }
  return "";
}

function amountFromUnknown(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const rec = asRecord(value);
  if (rec) {
    const inner = amountFromUnknown(rec.value ?? rec.amount);
    if (inner != null) return inner;
  }
  return null;
}

function usdcToMicro(amountUsdc: number): number {
  return Math.round(amountUsdc * USD_MICRO);
}

export function parseUsdcWebhook(body: unknown): NormalizedUsdc | { error: string } {
  const root = asRecord(body);
  if (!root) return { error: "invalid_json" };
  const data = asRecord(root.data) ?? {};
  const webhookData = asRecord(root.webhookData) ?? asRecord(root.webhook_data) ?? {};

  const txHash = pickString(
    root.tx_hash,
    root.txHash,
    root.transactionHash,
    data.txHash,
    data.tx_hash,
    webhookData.transactionHash,
    webhookData.txnHash,
  );
  const accountId = pickString(
    root.account_id,
    root.accountId,
    root.partnerUserRef,
    data.partnerUserRef,
    data.partner_user_ref,
    webhookData.partnerOrderId,
    webhookData.partner_order_id,
  );
  const chain = pickString(root.chain, data.purchaseNetwork, data.purchase_network, webhookData.network, USDC_CHAIN).toLowerCase();
  const asset = pickString(
    root.asset,
    data.purchaseCurrency,
    data.purchase_currency,
    webhookData.cryptoCurrency,
    webhookData.cryptoCurrencyCode,
    USDC_ASSET,
  ).toLowerCase();
  const status = pickString(root.status, root.eventType, root.eventID, data.status, webhookData.status).toLowerCase();

  let micro = 0;
  const microRaw = amountFromUnknown(root.amount_microusd);
  if (microRaw != null && Number.isInteger(microRaw)) {
    micro = microRaw;
  } else {
    const usdc = amountFromUnknown(
      root.amount_usdc ?? root.amount ?? data.purchaseAmount ?? data.purchase_amount ?? webhookData.cryptoAmount,
    );
    if (usdc != null) micro = usdcToMicro(usdc);
  }

  const provider = pickString(root.provider, root.eventType ? "coinbase" : "", root.eventID ? "transak" : "", "hosted");
  if (!isBaseTxHash(txHash)) return { error: "invalid_tx_hash" };
  if (!accountId) return { error: "missing_account" };
  if (!Number.isInteger(micro) || micro <= 0) return { error: "invalid_amount" };

  return {
    tx_hash: normalizeTxHash(txHash),
    account_id: accountId,
    amount_microusd: micro,
    chain: chain || USDC_CHAIN,
    asset: asset || USDC_ASSET,
    status,
    provider,
    confirmed: CONFIRMED.has(status),
  };
}

export type ApplyUsdcResult = { applied: boolean; reason: string };

export async function applyUsdcDeposit(
  store: NeuronpoolStore,
  parsed: NormalizedUsdc,
  payloadJson: string,
  now: number,
): Promise<ApplyUsdcResult> {
  if (!parsed.confirmed) return { applied: false, reason: "not_confirmed" };
  if (parsed.chain !== USDC_CHAIN) return { applied: false, reason: "unsupported_chain" };
  if (parsed.asset !== USDC_ASSET) return { applied: false, reason: "unsupported_asset" };

  const account = await store.getAccountById(parsed.account_id);
  if (!account) return { applied: false, reason: "unknown_account" };

  const credited = await creditAccount(
    store,
    parsed.account_id,
    parsed.amount_microusd,
    USDC_LEDGER_REASON,
    usdcLedgerKey(parsed.tx_hash),
    now,
  );
  const row: UsdcDeposit = {
    tx_hash: parsed.tx_hash,
    account_id: parsed.account_id,
    amount_microusd: parsed.amount_microusd,
    chain: parsed.chain,
    asset: parsed.asset,
    provider: parsed.provider,
    webhook_json: payloadJson,
    created_at: now,
  };
  await store.recordUsdcDeposit(row);
  return credited ? { applied: true, reason: "credited" } : { applied: false, reason: "duplicate_tx" };
}

export function buildOnrampUrl(
  env: {
    APP_URL: string;
    USDC_ONRAMP_URL?: string;
    USDC_ONRAMP_APP_ID?: string;
    USDC_ONRAMP_HOST?: string;
    USDC_DESTINATION_ADDRESS?: string;
  },
  accountId: string,
): string | null {
  const override = env.USDC_ONRAMP_URL?.trim();
  if (override) return override.replaceAll("{account_id}", encodeURIComponent(accountId));

  const appId = env.USDC_ONRAMP_APP_ID?.trim();
  const destination = env.USDC_DESTINATION_ADDRESS?.trim();
  if (!appId || !destination) return null;

  const host = (env.USDC_ONRAMP_HOST?.trim() || "https://pay.coinbase.com/buy").replace(/\/$/, "");
  const wallets = JSON.stringify([{ address: destination, blockchains: ["base"], assets: ["USDC"] }]);
  const url = new URL(host);
  url.searchParams.set("appId", appId);
  url.searchParams.set("defaultNetwork", "base");
  url.searchParams.set("defaultAsset", "USDC");
  url.searchParams.set("partnerUserRef", accountId);
  url.searchParams.set("destinationWallets", wallets);
  url.searchParams.set("redirectUrl", new URL("/dashboard?checkout=usdc_success", env.APP_URL).href);
  return url.toString();
}

export function registerUsdcRoutes(app: App, deps: AppDeps) {
  app.post("/webhooks/usdc", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const secret = c.env.USDC_ONRAMP_WEBHOOK_SECRET;
    if (!secret) return c.json({ error: "webhook_unconfigured" }, 503);
    if (!verifyUsdcBearer(c.req.header("Authorization"), secret)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const payload = await c.req.text();
    let body: unknown;
    try {
      body = JSON.parse(payload) as unknown;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const parsed = parseUsdcWebhook(body);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    const rpcUrl = c.env.CHAIN_RPC_URL?.trim();
    const token = c.env.USDC_CONTRACT_ADDRESS?.trim();
    const destination = c.env.USDC_DESTINATION_ADDRESS?.trim();
    if (parsed.confirmed && rpcUrl && token && destination && !isAirGapped(c.env)) {
      let moved: bigint | null;
      try {
        moved = await erc20TransferredTo({ url: rpcUrl, token, destination, txHash: parsed.tx_hash, fetch: deps.chainFetch });
      } catch {
        return c.json({ error: "chain_unavailable" }, 503);
      }
      if (moved == null) return c.json({ applied: false, reason: "tx_not_found" }, 409);
      if (moved < BigInt(parsed.amount_microusd)) return c.json({ applied: false, reason: "amount_mismatch" }, 409);
    }
    const result = await applyUsdcDeposit(c.get("store"), parsed, payload, now);
    return c.json(result);
  });

  app.get("/usdc/onramp", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/usdc/onramp"));
    const url = buildOnrampUrl(c.env, account.id);
    if (!url) return c.redirect("/dashboard/usage?flash=usdc_unconfigured");
    return c.redirect(url);
  });
}
