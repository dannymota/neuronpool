import { MIN_JOB_MICROUSD } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_TTL_MS,
  CATALOG_SEED,
  EMBEDDING_MODEL_ID,
  getModel,
  hasModality,
  isPresignedObjectUrl,
  listEnabledModels,
  mintArtifactGrant,
  parseModalities,
  parseOrgArtifacts,
  listingPricing,
  priceForModel,
  priceForImages,
  priceForAudioSeconds,
  usdPerMillionTokens,
  type CatalogModel,
  IMAGE_MODEL_ID,
  STT_MODEL_ID,
} from "./catalog";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import { json, makeApp, signup } from "./test-helpers";

function model(overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    id: "test-model",
    family: "test",
    params_b: 1,
    quant: "Q4_K_M",
    context_len: 8192,
    min_ram_gb: 4,
    input_microusd_per_token: 20000,
    output_microusd_per_token: 40000,
    modalities_json: '["text"]',
    enabled: 1,
    created_at: 0,
    ...overrides,
  };
}

describe("priceForModel", () => {
  it("prices prompt + completion tokens at the per-million rate", () => {
    expect(priceForModel(model(), 1_000_000, 1_000_000)).toBe(60_000);
    const gpt = model({ input_microusd_per_token: 15000, output_microusd_per_token: 70000 });
    expect(priceForModel(gpt, 500, 4096)).toBe(Math.round((500 * 15000 + 4096 * 70000) / 1_000_000));
  });

  it("floors tiny jobs at MIN_JOB_MICROUSD", () => {
    expect(priceForModel(model(), 1, 1)).toBe(MIN_JOB_MICROUSD);
    expect(priceForModel(model(), 0, 0)).toBe(MIN_JOB_MICROUSD);
  });

  it("clamps negative token counts to zero", () => {
    expect(priceForModel(model(), -100, -100)).toBe(MIN_JOB_MICROUSD);
  });

  it("prices org-private overlay models at 0 without the min-job floor", () => {
    expect(priceForModel(model({ org_id: "org_a", visibility: "private" }), 1_000_000, 1_000_000)).toBe(0);
    expect(priceForModel(model({ org_id: "org_a", visibility: "private" }), 0, 0)).toBe(0);
  });
});

describe("listingPricing", () => {
  it("converts catalog micro-USD-per-million into USD per million tokens", () => {
    expect(usdPerMillionTokens(15000)).toBe(0.015);
    expect(usdPerMillionTokens(70000)).toBe(0.07);
    expect(listingPricing(model({ input_microusd_per_token: 15000, output_microusd_per_token: 70000 }))).toEqual({
      input_microusd_per_token: 15000,
      output_microusd_per_token: 70000,
      input_microusd_per_million_tokens: 15000,
      output_microusd_per_million_tokens: 70000,
      input: 0.015,
      output: 0.07,
    });
  });
});

describe("catalog store access", () => {
  it("reads seeded models and returns null for unknown ids", async () => {
    const store = new MemoryNeuronpoolStore();
    const tiny = await getModel(store, "neuronpool-tiny-chat");
    expect(tiny).toMatchObject({ id: "neuronpool-tiny-chat", context_len: 4096, input_microusd_per_token: 1000 });
    expect(await getModel(store, "does-not-exist")).toBeNull();
  });

  it("lists exactly the enabled seed models", async () => {
    const store = new MemoryNeuronpoolStore();
    const enabled = await listEnabledModels(store);
    expect(enabled.map((m) => m.id).sort()).toEqual(CATALOG_SEED.map((m) => m.id).sort());
    expect(enabled.every((m) => m.enabled === 1)).toBe(true);
  });

  it("declares embedding on nomic-embed-text and text on chat seeds", async () => {
    const store = new MemoryNeuronpoolStore();
    const embed = await getModel(store, EMBEDDING_MODEL_ID);
    expect(embed).not.toBeNull();
    expect(parseModalities(embed!.modalities_json)).toEqual(["embedding"]);
    expect(hasModality(embed!, "embedding")).toBe(true);
    expect(hasModality(embed!, "text")).toBe(false);
    const chat = await getModel(store, "neuronpool-tiny-chat");
    expect(hasModality(chat!, "text")).toBe(true);
    expect(hasModality(chat!, "embedding")).toBe(false);
  });

  it("declares image/stt modalities and media prices", async () => {
    const store = new MemoryNeuronpoolStore();
    const image = await getModel(store, IMAGE_MODEL_ID);
    const stt = await getModel(store, STT_MODEL_ID);
    expect(parseModalities(image!.modalities_json)).toEqual(["image"]);
    expect(hasModality(image!, "image")).toBe(true);
    expect(hasModality(image!, "text")).toBe(false);
    expect(parseModalities(stt!.modalities_json)).toEqual(["stt"]);
    expect(hasModality(stt!, "stt")).toBe(true);
    expect(priceForImages(image!, 2)).toBe(20_000);
    expect(priceForAudioSeconds(stt!, 3)).toBe(300);
    expect(priceForImages(image!, 0)).toBe(MIN_JOB_MICROUSD);
    expect(listingPricing(image!)).toMatchObject({
      image_microusd: 10_000,
      image: 0.01,
    });
    expect(listingPricing(stt!)).toMatchObject({
      audio_microusd_per_second: 100,
      audio_second: 0.0001,
    });
    const chat = await getModel(store, "neuronpool-tiny-chat");
    expect(listingPricing(chat!)).toEqual({
      input_microusd_per_token: 1000,
      output_microusd_per_token: 2000,
      input_microusd_per_million_tokens: 1000,
      output_microusd_per_million_tokens: 2000,
      input: 0.001,
      output: 0.002,
    });
  });
});

describe("org overlay artifacts", () => {
  it("parses artifacts_json and detects customer S3/R2 presigns", () => {
    const parsed = parseOrgArtifacts(
      JSON.stringify({
        gguf: {
          url: "https://bucket.s3.amazonaws.com/m.gguf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc",
          sha256: "dead",
          size: 12,
          source: "s3",
        },
      }),
    );
    expect(parsed.gguf).toMatchObject({ sha256: "dead", size: 12, source: "s3" });
    expect(isPresignedObjectUrl(parsed.gguf!.url)).toBe(true);
    expect(isPresignedObjectUrl("https://models.example.test/plain.gguf")).toBe(false);
    expect(mintArtifactGrant(parsed.gguf!, 1_000)).toMatchObject({
      source: "s3",
      sha256: "dead",
      expires_at: 1_000 + ARTIFACT_TTL_MS,
    });
  });

  it("resolves an org overlay id and hides it without org scope", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.createOrg({ id: "org_a", slug: "acme", name: "Acme", plan: "team", region: null, created_at: 1 });
    await store.upsertOrgModel({
      org_id: "org_a",
      model_id: "acme-secure-8b",
      artifacts_json: "{}",
      context_length: 4096,
      visibility: "private",
    });
    expect(await getModel(store, "acme-secure-8b")).toBeNull();
    expect(await getModel(store, "acme-secure-8b", "org_a")).toMatchObject({
      id: "acme-secure-8b",
      input_microusd_per_token: 0,
      visibility: "private",
    });
    expect((await listEnabledModels(store, "org_a")).map((m) => m.id)).toContain("acme-secure-8b");
    expect((await listEnabledModels(store)).map((m) => m.id)).not.toContain("acme-secure-8b");
  });
});

describe("/v1/models org overlay + /v1/catalog/:id/artifacts", () => {
  const artifacts = {
    gguf: {
      url: "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=cafe",
      sha256: "aa".repeat(32),
      size: 2048,
      source: "s3" as const,
    },
  };

  async function seedTenant(
    ctx: ReturnType<typeof makeApp>,
    email: string,
    orgName: string,
    modelId: string,
  ) {
    const { app, env, store } = ctx;
    const { cookie } = await signup(app, env, email);
    const orgRes = await app.request(
      "/v1/orgs",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: orgName, plan: "enterprise" }) },
      env,
    );
    const { org } = await json<{ org: { id: string } }>(orgRes);
    const keyRes = await app.request(
      "/v1/api-keys",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "org", org_id: org.id }),
      },
      env,
    );
    const { key } = await json<{ key: string }>(keyRes);
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const register = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: `${orgName}-box`, runner: "llamacpp", models: [modelId] }),
      },
      env,
    );
    const { host } = await json<{ host: { id: string } }>(register);
    const current = await store.getHost(host.id);
    await store.upsertHost({ ...current!, org_id: org.id });
    await store.upsertOrgModel({
      org_id: org.id,
      model_id: modelId,
      artifacts_json: JSON.stringify(artifacts),
      context_length: 8192,
      visibility: "private",
    });
    return { org, key, token, hostId: host.id };
  }

  it("lists the private model for an org key at price 0 and hides it from another org", async () => {
    const ctx = makeApp({ now: () => 5_000_000 });
    const a = await seedTenant(ctx, "owner-a@example.com", "AcmeA", "acme-secure-8b");
    const b = await seedTenant(ctx, "owner-b@example.com", "AcmeB", "beta-secure-8b");

    const listedA = await ctx.app.request("/v1/models", { headers: { Authorization: `Bearer ${a.key}` } }, ctx.env);
    const bodyA = await json<{ data: Array<{ id: string; pricing: { input_microusd_per_token: number; output_microusd_per_token: number }; visibility?: string }> }>(listedA);
    const privateA = bodyA.data.find((m) => m.id === "acme-secure-8b");
    expect(privateA).toMatchObject({
      id: "acme-secure-8b",
      pricing: { input_microusd_per_token: 0, output_microusd_per_token: 0, input: 0, output: 0 },
      visibility: "private",
    });
    expect(bodyA.data.map((m) => m.id)).not.toContain("beta-secure-8b");

    const listedB = await ctx.app.request("/v1/models", { headers: { Authorization: `Bearer ${b.key}` } }, ctx.env);
    const idsB = (await json<{ data: Array<{ id: string }> }>(listedB)).data.map((m) => m.id);
    expect(idsB).toContain("beta-secure-8b");
    expect(idsB).not.toContain("acme-secure-8b");

    const anon = await ctx.app.request("/v1/models", {}, ctx.env);
    const anonIds = (await json<{ data: Array<{ id: string }> }>(anon)).data.map((m) => m.id);
    expect(anonIds).not.toContain("acme-secure-8b");
    expect(anonIds).not.toContain("beta-secure-8b");
  });

  it("lets a host in org A pull artifacts and 404s a host in org B", async () => {
    const ctx = makeApp({ now: () => 5_000_000 });
    const a = await seedTenant(ctx, "host-a@example.com", "PullA", "acme-secure-8b");
    const b = await seedTenant(ctx, "host-b@example.com", "PullB", "beta-secure-8b");

    const ok = await ctx.app.request(`/v1/catalog/acme-secure-8b/artifacts?platform=gguf&host_id=${a.hostId}`, {
      headers: { Authorization: `Bearer ${a.token}` },
    }, ctx.env);
    expect(ok.status).toBe(200);
    const grant = await json<{ url: string; sha256: string; size: number; source: string; expires_at: number }>(ok);
    expect(grant).toMatchObject({ sha256: artifacts.gguf.sha256, size: 2048, source: "s3" });
    expect(grant.url).toContain("X-Amz-Signature=cafe");
    expect(grant.expires_at).toBe(5_000_000 + ARTIFACT_TTL_MS);

    const stranger = await ctx.app.request("/v1/catalog/acme-secure-8b/artifacts?platform=gguf", {
      headers: { Authorization: `Bearer ${b.token}` },
    }, ctx.env);
    expect(stranger.status).toBe(404);

    const unauth = await ctx.app.request("/v1/catalog/acme-secure-8b/artifacts", {}, ctx.env);
    expect(unauth.status).toBe(401);
  });
});
