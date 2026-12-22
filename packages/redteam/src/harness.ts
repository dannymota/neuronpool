import { ed25519 } from "@noble/curves/ed25519.js";
import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { createApp } from "../../../apps/coordinator/src/app";
import { MemoryJobHub } from "../../../apps/coordinator/src/jobs/job-hub";
import { MemoryNeuronpoolStore } from "../../../apps/coordinator/src/storage/memory-store";
import { creditAccount } from "../../../apps/coordinator/src/billing/metering";
import { fakeRateLimit, type RateLimitBindings } from "../../../apps/coordinator/src/rate-limit";
import { sessionCookie, testEnv } from "../../../apps/coordinator/src/test-helpers";
import { MockHost } from "./mock-host";
import { createRng } from "./rng";
import type { AttackContext, Fetcher } from "./types";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

export type HarnessOpts = {
  seed: number;
  now?: number;
  rateLimits?: RateLimitBindings;
  creditsMicrousd?: number;
};

export async function createHarness(opts: HarnessOpts): Promise<AttackContext> {
  const nowValue = opts.now ?? 1_700_000_000_000;
  const now = () => nowValue;
  const rng = createRng(opts.seed);
  const store = new MemoryNeuronpoolStore();
  const jobs = new MemoryJobHub();
  const rateLimits = opts.rateLimits ?? {
    RL_SIGNUP: fakeRateLimit(10_000),
    RL_API: fakeRateLimit(10_000),
    RL_LEASE: fakeRateLimit(10_000),
  };
  const app = createApp({ store, jobs, now, rateLimits });
  const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" });
  const fetch: Fetcher = async (path, init) => app.request(path, init, env);

  const signup = await fetch("/v1/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ email: "redteam@example.com", password: "password1234", accepted_terms: true }),
  });
  const cookie = sessionCookie(signup);
  const account = (await readJson<{ account: { id: string } }>(signup)).account;
  await creditAccount(store, account.id, opts.creditsMicrousd ?? 10_000_000, "credit_pack", "seed:redteam", nowValue);

  const session = { Cookie: `neuronpool_session=${cookie}` };
  const owner = await fetch("/v1/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
    body: JSON.stringify({ email: "computers@example.com", password: "password1234", accepted_terms: true }),
  });
  const ownerCookie = sessionCookie(owner);
  const owning = { Cookie: `neuronpool_session=${ownerCookie}` };
  const tokA = (await readJson<{ token: string }>(await fetch("/v1/host-tokens", { method: "POST", headers: owning }))).token;
  const tokB = (await readJson<{ token: string }>(await fetch("/v1/host-tokens", { method: "POST", headers: owning }))).token;
  const apiKey = (await readJson<{ key: string }>(
    await fetch("/v1/api-keys", { method: "POST", headers: { ...session, "Content-Type": "application/json" }, body: "{}" }),
  )).key;

  const signPriv = ed25519.utils.randomSecretKey();
  const signPub = b64(ed25519.getPublicKey(signPriv));

  const regA = await fetch("/v1/host/register", {
    method: "POST",
    headers: { Authorization: `Bearer ${tokA}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      sell_idle: true,
      os: "linux",
      hostname: "redteam-a",
      runner: "llamacpp",
      models: [PHASE0_MODEL_ID],
      sign_pubkey: signPub,
    }),
  });
  const hostA = (await readJson<{ host: { id: string } }>(regA)).host;

  const regB = await fetch("/v1/host/register", {
    method: "POST",
    headers: { Authorization: `Bearer ${tokB}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      sell_idle: true,
      os: "linux",
      hostname: "redteam-b",
      runner: "llamacpp",
      models: [PHASE0_MODEL_ID],
    }),
  });
  const hostB = (await readJson<{ host: { id: string } }>(regB)).host;

  const mockHost = new MockHost(fetch, tokA, hostA.id);
  const mockHostB = new MockHost(fetch, tokB, hostB.id);

  return {
    fetch,
    store,
    env,
    now,
    rng,
    apiKey,
    hostToken: tokA,
    hostId: hostA.id,
    accountId: account.id,
    cookie,
    ownerCookie,
    hostB: { token: tokB, id: hostB.id },
    sign: { priv: signPriv, pub: signPub },
    mockHost,
    mockHostB,
  };
}

export function buyerHeaders(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public", ...extra };
}

export function hostAuth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

export async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}
