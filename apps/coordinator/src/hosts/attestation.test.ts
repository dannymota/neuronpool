import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../crypto";
import { hostPseudonym } from "../jobs/job-hub";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";
import type { Host } from "../types";

const NOW = 5_000_000;

type PublicHostAttestation = {
  host: string;
  os: Host["os"];
  trust_level: string;
  build_hash: string | null;
  version: string | null;
  sign_pubkey: string | null;
  last_challenge_at: number | null;
  reputation_band: string;
};

async function seedHost(
  store: { upsertHost: (h: Host) => Promise<Host> },
  accountId: string,
  seed: Partial<Host> & { id: string },
): Promise<Host> {
  return store.upsertHost({
    sell_idle: 1,
    account_id: accountId,
    os: "linux",
    hostname: `secret-box-${seed.id}`,
    runner: "llamacpp",
    models_json: '["neuronpool-tiny-chat"]',
    sign_pubkey: "c2lnbl9wdWJrZXk=",
    trust_level: "software",
    probation: 0,
    quarantined: 0,
    reputation: 85,
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...seed,
  } as Host);
}

describe("GET /v1/providers/attestation", () => {
  it("is public, unauthenticated, cached 60s, and empty when no hosts are online", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/providers/attestation", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(await json<PublicHostAttestation[]>(res)).toEqual([]);
  });

  it("returns the host pseudonym and never leaks account ids, host ids, emails, or hostnames", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body } = await signup(app, env, "owner@secret.example");
    const host = await seedHost(store, body.account.id, { id: "host_attestation_1" });
    await store.createHostChallenge({
      id: "chal_1",
      host_id: host.id,
      nonce: "nonce-1",
      issued_at: NOW - 1_000,
      answered_at: NOW - 500,
      ok: 1,
    });

    const res = await app.request("/v1/providers/attestation", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const rows = await json<PublicHostAttestation[]>(res);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      host: await hostPseudonym(host.id),
      os: "linux",
      trust_level: "software",
      build_hash: null,
      version: null,
      sign_pubkey: "c2lnbl9wdWJrZXk=",
      last_challenge_at: NOW - 500,
      reputation_band: "good",
    });

    const dumped = JSON.stringify(rows);
    expect(dumped).not.toContain(body.account.id);
    expect(dumped).not.toContain(host.id);
    expect(dumped).not.toContain("owner@secret.example");
    expect(dumped).not.toContain(`secret-box-${host.id}`);
    expect(dumped).not.toContain("hostname");
    expect(dumped).not.toContain("account_id");
    expect(Object.keys(rows[0]!).sort()).toEqual(
      ["build_hash", "host", "last_challenge_at", "os", "reputation_band", "sign_pubkey", "trust_level", "version"].sort(),
    );
  });

  it("omits offline hosts and surfaces the reputation band without PII", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body } = await signup(app, env, "second@secret.example");
    await seedHost(store, body.account.id, {
      id: "host_offline",
      last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1,
    });
    await seedHost(store, body.account.id, {
      id: "host_quarantined",
      reputation: 10,
      quarantined: 1,
      probation: 0,
    });

    const rows = await json<PublicHostAttestation[]>(await app.request("/v1/providers/attestation", {}, env));
    expect(rows.map((r) => r.reputation_band)).toEqual(["bad"]);
    expect(JSON.stringify(rows)).not.toContain(body.account.id);
    expect(JSON.stringify(rows)).not.toContain("host_offline");
    expect(JSON.stringify(rows)).not.toContain("host_quarantined");
  });
});

describe("buyer min-trust filter", () => {
  async function chat(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    apiKey: string,
    extraHeaders: Record<string, string> = {},
  ) {
    return app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
  }

  it("returns 503 with an explicit message when hardware is requested and none are online", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "hw-buyer@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-hw", NOW);
    await seedHost(store, body.account.id, { id: "only_software", trust_level: "software" });
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const viaHeader = await chat(app, env, apiKey, { "X-NeuronPool-Min-Trust": "hardware" });
    expect(viaHeader.status).toBe(503);
    const headerBody = await json<{ error: { message: string; type: string } }>(viaHeader);
    expect(headerBody.error.type).toBe("server_error");
    expect(headerBody.error.message).toMatch(/hardware/i);
    expect(headerBody.error.message).toMatch(/online/i);

    const plaintext = "sk-neuronpool-mintrusthw0001";
    await store.createApiKey({
      id: "key_hw_col",
      account_id: body.account.id,
      name: "hw",
      prefix: plaintext.slice(0, 16),
      key_hash: await sha256Hex(plaintext),
      min_trust: "hardware",
      created_at: NOW,
    });
    const viaColumn = await chat(app, env, plaintext);
    expect(viaColumn.status).toBe(503);
    expect((await json<{ error: { message: string } }>(viaColumn)).error.message).toMatch(/hardware/i);
  });

  it("returns 400 messages_required before a min-trust 503 when messages are missing", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "nomsg-hw-chat@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-nomsg-hw-chat", NOW);
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Min-Trust": "hardware",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [] }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "messages_required", type: "invalid_request_error" } });
  });

  it("returns 404 model_not_found before a min-trust 503 for an unknown model", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "unknown-hw-chat@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-unknown-hw-chat", NOW);
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Min-Trust": "hardware",
        },
        body: JSON.stringify({ model: "does-not-exist", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ error: { code: "model_not_found", type: "invalid_request_error" } });
  });

  it("routes to a hardware host when the header asks for hardware", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "hw-ok@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-hw-ok", NOW);
    await seedHost(store, (await signup(app, env, "computers@example.com")).body.account.id, { id: "hw_host", trust_level: "hardware", probation: 0 });
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const pending = chat(app, env, apiKey, { "X-NeuronPool-Min-Trust": "hardware" });
    let job = null as Awaited<ReturnType<typeof store.getJob>>;
    for (let i = 0; i < 40; i++) {
      job = [...store.jobs.values()].at(-1) ?? null;
      if (job) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(job?.model).toBe("neuronpool-tiny-chat");
    pending.catch(() => undefined);
  });
});
