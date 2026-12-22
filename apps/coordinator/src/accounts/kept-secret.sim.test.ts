import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { randomToken } from "../crypto";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { seeded, signup, testEnv } from "../test-helpers";
import { keepSecret, readSecret } from "./kept-secret";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 10) }, (_, at) => 8101 + at);
const base64 = (random: () => number) => btoa(String.fromCharCode(...Array.from({ length: 32 }, () => Math.floor(random() * 256))));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("an organization's sign-in secret", () => {
  it.each(SEEDS)("cannot be read from the database, and reaches only its own provider (seed %i)", async (seed) => {
    const random = seeded(seed);
    const store = new MemoryNeuronpoolStore();
    const sent: (string | null)[] = [];
    const issuer = "https://idp.example.test";
    const app = createApp({
      store,
      jobs: new MemoryJobHub(),
      now: () => 1_000,
      oidcHttp: {
        fetchDiscovery: async () => ({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }),
        fetchJwks: async () => ({ keys: [] }),
        exchangeCode: async (_url, body) => {
          sent.push(body.get("client_secret"));
          throw new Error("no code");
        },
      },
    });
    const keys = { EDR_KMS_KEY: random() < 0.6 ? base64(random) : undefined, COORDINATOR_SIGNING_KEY: random() < 0.6 ? base64(random) : undefined };
    let env = testEnv(keys);
    const { cookie } = await signup(app, env, `owner-${seed}@example.com`);
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", Origin: env.APP_URL! };
    const company = async (name: string, secret: string) => {
      const { org } = (await (await app.request("/v1/orgs", { method: "POST", headers, body: JSON.stringify({ name }) }, env)).json()) as { org: { id: string; slug: string } };
      const saved = await app.request(`/v1/orgs/${org.id}/sso`, { method: "PUT", headers, body: JSON.stringify({ type: "oidc", issuer, client_id: "client", client_secret: secret }) }, env);
      expect(saved.status).toBe(200);
      return org;
    };
    const signIn = async (slug: string) => {
      sent.length = 0;
      const start = await app.request(`/sso/${slug}/start`, {}, env);
      const state = new URL(start.headers.get("location")!).searchParams.get("state");
      const [, request = "", value = ""] = /neuronpool_sso_([^=]+)=(\w+)/.exec(start.headers.get("set-cookie") ?? "") ?? [];
      return app.request(`/sso/callback?code=code&state=${state}`, { headers: { Cookie: `neuronpool_sso_${request}=${value}` } }, env);
    };
    const secrets = [randomToken("é-"), randomToken("two:")];
    const [first, second] = [await company("First", secrets[0]!), await company("Second", secrets[1]!)];
    const hidden = Boolean(keys.EDR_KMS_KEY || keys.COORDINATOR_SIGNING_KEY);
    for (const [at, org] of [first, second].entries()) {
      const kept = (await store.getOrgSsoConfig(org.id))!.client_secret!;
      expect(kept.includes(secrets[at]!), `seed ${seed}`).toBe(!hidden);
      await signIn(org.slug);
      expect(sent).toEqual([secrets[at]]);
    }
    await store.upsertOrgSsoConfig({ ...(await store.getOrgSsoConfig(first.id))!, client_secret: (await store.getOrgSsoConfig(second.id))!.client_secret });
    const moved = await signIn(first.slug);
    expect(sent).toEqual(hidden ? [] : [secrets[1]]);
    if (hidden) expect(await moved.json()).toMatchObject({ error: "sso_secret_unreadable" });
    env = testEnv({ ...keys, EDR_KMS_KEY: keys.EDR_KMS_KEY ?? base64(random) });
    await signIn(second.slug);
    expect(sent, `seed ${seed} a key added later`).toEqual([secrets[1]]);
    env = testEnv({ EDR_KMS_KEY: base64(random), COORDINATOR_SIGNING_KEY: base64(random) });
    await signIn(second.slug);
    expect(sent, `seed ${seed} other keys`).toEqual(hidden ? [] : [secrets[1]]);
    await store.upsertOrgSsoConfig({ ...(await store.getOrgSsoConfig(second.id))!, client_secret: "saved before" });
    await signIn(second.slug);
    expect(sent).toEqual(["saved before"]);
  });

  it("turns away anything that was changed", async () => {
    const env = { COORDINATOR_SIGNING_KEY: "a key" };
    const kept = await keepSecret("the secret", "org", env);
    expect(await readSecret(kept, "org", env)).toBe("the secret");
    for (let at = "sealed:1:".length; at < kept.length; at += 1) {
      const changed = `${kept.slice(0, at)}${kept[at] === "A" ? "B" : "A"}${kept.slice(at + 1)}`;
      const read = await readSecret(changed, "org", env);
      if (read !== null) expect([":", "="].some((sign) => kept.slice(at, at + 3).includes(sign)), changed).toBe(true);
    }
  });
});
