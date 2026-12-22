import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const KEPT_KEYS = ["COORDINATOR_SIGNING_KEY", "EDR_KMS_KEY"];

const isKey = (value) => typeof value === "string" && Buffer.from(value, "base64").length === 32;

export function keepKeys(environment, folder) {
  const wrong = KEPT_KEYS.filter((name) => environment[name] && !isKey(environment[name]));
  if (wrong.length > 0) throw new Error(`${wrong.join(" and ")} must be 32 random bytes in base64. Make one with: openssl rand -base64 32`);
  const file = path.join(folder, "keys.json");
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const missing = KEPT_KEYS.filter((name) => !environment[name] && !isKey(saved[name]));
  for (const name of missing) saved[name] = randomBytes(32).toString("base64");
  if (missing.length > 0) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  }
  return { ...saved, ...Object.fromEntries(Object.entries(environment).filter(([, value]) => value)) };
}

export const defaults = (port) => ({
  APP_NAME: "NeuronPool",
  APP_URL: `http://localhost:${port}`,
  AIR_GAPPED: "0",
  POOL_LIMITS: "off",
  PAYOUT_FEE_BPS: "0",
  TIME_ZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
});

export const OPTIONAL = [
  "ALLOW_PRIVATE_ADDRESSES",
  "SEARCH_INDEX",
  "ALERT_EMAIL",
  "ALERT_WEBHOOK_URL",
  "CHAIN_FROM_ADDRESS",
  "CHAIN_RECEIPTS_ADDRESS",
  "CHAIN_RPC_URL",
  "COORDINATOR_SIGNING_KEY",
  "DISCORD_PUBLIC_KEY",
  "EDR_KMS_KEY",
  "FEDERATION_ADMIN_TOKEN",
  "FEDERATION_KEY",
  "GITHUB_TOKEN",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "HF_BILLING_TOKEN",
  "MAX_COMPUTERS_PER_ACCOUNT",
  "NOTIFY_FROM",
  "NOTIFY_UNSUBSCRIBE_SECRET",
  "OPS_KEY",
  "POE_ACCESS_KEY",
  "RELEASE_PUBKEY",
  "RESEND_API_KEY",
  "SIEM_HEC_TOKEN",
  "SIEM_WEBHOOK_URL",
  "STRIPE_MODE",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "USDC_CONTRACT_ADDRESS",
  "USDC_DESTINATION_ADDRESS",
  "USDC_ONRAMP_APP_ID",
  "USDC_ONRAMP_HOST",
  "USDC_ONRAMP_URL",
  "USDC_ONRAMP_WEBHOOK_SECRET",
  "VERIFY_BUDGET_BPS",
];

export function settings(environment, port) {
  const start = defaults(port);
  const given = Object.fromEntries([...Object.keys(start), ...OPTIONAL].filter((name) => environment[name]).map((name) => [name, environment[name]]));
  return { ...start, ...given };
}

const SERVER_ONLY = ["DATA_DIR", "HOST", "PORT", "TRUST_PROXY"];
const plain = (name) => name.toUpperCase().replace(/[^A-Z0-9]/g, "");

function edits(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

export function misspelled(environment, port = 8787) {
  const known = [...Object.keys(defaults(port)), ...OPTIONAL, ...SERVER_ONLY];
  return Object.keys(environment).flatMap((name) => {
    if (known.includes(name) || !environment[name]) return [];
    const near = known.find((one) => plain(one) === plain(name) || (plain(one).length >= 7 && Math.abs(one.length - name.length) <= 2 && edits(plain(one), plain(name)) <= 2));
    return near ? [`${name} is not a setting. Use ${near}.`] : [];
  });
}

export function checkFee(value) {
  if (!value) return;
  const fee = Number(value);
  if (!Number.isInteger(fee) || fee < 0 || fee > 10_000) throw new Error(`PAYOUT_FEE_BPS is "${value}". Use hundredths of a percent, from 0 to 10000, such as 500 for 5%.`);
}

const isOff = (value) => ["", "0", "off", "false", "no"].includes(String(value ?? "").trim().toLowerCase());

export function summary(chosen, { folder, host, port }) {
  const emails = !isOff(chosen.AIR_GAPPED) ? "off, because AIR_GAPPED is on" : chosen.RESEND_API_KEY && chosen.NOTIFY_FROM ? `from ${chosen.NOTIFY_FROM}` : "off";
  const payments = !chosen.STRIPE_SECRET_KEY || !isOff(chosen.AIR_GAPPED) ? "off" : /^(sk|rk)_live_/.test(chosen.STRIPE_SECRET_KEY) ? "live" : "test";
  return [
    `Listening on ${host}:${port}`,
    `Data folder: ${folder}`,
    `Air-gapped: ${isOff(chosen.AIR_GAPPED) ? "off" : "on"}`,
    `Pool limits: ${isOff(chosen.POOL_LIMITS) ? "off" : "on"}`,
    `Payments: ${payments}`,
    `Emails: ${emails}`,
  ];
}
