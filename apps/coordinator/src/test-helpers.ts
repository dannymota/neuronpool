import { toHex } from "./crypto";
import { createApp } from "./app";
import type { EdrHttpClient } from "./hosts/edr/types";
import { MemoryJobHub } from "./jobs/job-hub";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import type { DlpHook } from "./accounts/policy";
import type { OidcHttp, OidcVerifier } from "./accounts/sso";
import type { Bindings } from "./types";
import type { StripeHttp } from "./billing/stripe";

export function testEnv(overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: {} as D1Database,
    JOB_BRIDGE: {} as DurableObjectNamespace,
    APP_NAME: "NeuronPool",
    APP_URL: "https://neuronpool.example.test",
    ...overrides,
  };
}

export function makeApp(
  opts: {
    stripeHttp?: StripeHttp;
    now?: () => number;
    firstTokenDeadlineMs?: number;
    edrHttp?: EdrHttpClient;
    dlp?: DlpHook;
    oidcHttp?: OidcHttp;
    oidcVerifier?: OidcVerifier;
  } = {},
) {
  const store = new MemoryNeuronpoolStore();
  const jobs = new MemoryJobHub();
  const app = createApp({
    store,
    jobs,
    stripeHttp: opts.stripeHttp,
    now: opts.now,
    firstTokenDeadlineMs: opts.firstTokenDeadlineMs,
    edrHttp: opts.edrHttp,
    dlp: opts.dlp,
    oidcHttp: opts.oidcHttp,
    oidcVerifier: opts.oidcVerifier,
  });
  return { app, store, jobs, env: testEnv({ STRIPE_SECRET_KEY: opts.stripeHttp ? "sk_test_x" : undefined, STRIPE_WEBHOOK_SECRET: "whsec_test" }) };
}

export const answeringProvider: OidcHttp = {
  fetchDiscovery: async (issuer) => ({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` }),
  fetchJwks: async () => ({ keys: [] }),
  exchangeCode: async () => ({}),
};

export function sessionCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const match = cookie.match(/neuronpool_session=([^;]+)/);
    if (match?.[1]) return match[1];
  }
  return "";
}

export async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

export async function signup(app: ReturnType<typeof createApp>, env: Bindings, email = "buyer@example.com", password = "password1234") {
  const res = await app.request(
    "/v1/auth/signup",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, accepted_terms: true }) },
    env,
  );
  const cookie = sessionCookie(res);
  const body = await json<{ account: { id: string; email: string }; session_id: string }>(res);
  return { res, cookie, body };
}

export async function verifySsoDomain(
  store: import("./storage/store").NeuronpoolStore,
  orgId: string,
  domain: string,
  now = 1,
): Promise<void> {
  const cfg = await store.getOrgSsoConfig(orgId);
  await store.upsertOrgSsoConfig({
    org_id: orgId,
    type: cfg?.type ?? "oidc",
    issuer: cfg?.issuer ?? "https://idp.example.test",
    client_id: cfg?.client_id ?? "client-1",
    client_secret: cfg?.client_secret ?? null,
    domain,
    enforced: cfg?.enforced ?? 0,
    idp_metadata_xml: cfg?.idp_metadata_xml ?? null,
    idp_cert: cfg?.idp_cert ?? null,
    created_at: cfg?.created_at ?? now,
    updated_at: now,
    pending_domain: null,
    domain_token: null,
    domain_verified_at: now,
  });
}

export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const CIPHER_WORK = ["decrypt", "deriveBits", "deriveKey", "digest", "encrypt", "exportKey", "generateKey", "importKey", "sign", "verify"] as const;
const REAL_TURNS = 3;
const MOST_WORK_TURNS = 100_000;
let cipherWork: { open: number } | null = null;

function countCipherWork(): { open: number } {
  const work = { open: 0 };
  const subtle = crypto.subtle as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of CIPHER_WORK) {
    const real = subtle[name]!.bind(crypto.subtle);
    Object.defineProperty(subtle, name, {
      configurable: true,
      value: async (...args: unknown[]) => {
        work.open += 1;
        try {
          return await real(...args);
        } finally {
          work.open -= 1;
        }
      },
    });
  }
  return work;
}

export async function realWorkDone(busy: () => boolean = () => false, mostTurns = REAL_TURNS): Promise<void> {
  const work = (cipherWork ??= countCipherWork());
  for (let quiet = 0, turn = 0; quiet < REAL_TURNS || (busy() && quiet < mostTurns); turn++) {
    if (turn > MOST_WORK_TURNS) throw new Error("work never finished");
    await new Promise<void>((resolve) => setImmediate(resolve));
    quiet = work.open > 0 ? 0 : quiet + 1;
  }
}

export async function signDiscordBody(privateKey: CryptoKey, timestamp: string, body: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(timestamp + body)));
  return toHex(sig);
}
