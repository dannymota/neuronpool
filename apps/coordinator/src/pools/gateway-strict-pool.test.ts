import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

describe("chat gateway strict_pool", () => {
  it("does not bill public when a strict org's empty pool opted into public spend", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "chat-strict@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-chat-strict", now);

    const org = await store.createOrg({
      id: "org_strict_chat",
      slug: "strict-chat",
      name: "Strict Chat",
      plan: "enterprise",
      region: "auto",
      allowed_countries_json: null,
      strict_pool: 1,
      created_at: now,
    });
    await store.addOrgMember({ org_id: org.id, account_id: body.account.id, role: "owner", created_at: now });

    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Empty", allow_public_spend: true, org_id: org.id }),
          },
          env,
        ),
      )
    ).pool;

    const token = (
      await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))
    ).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    await store.updateHostReputation(host.id, { reputation: 80, probation: 0, quarantined: 0 }, now);

    const mintKey = async (opts: { poolId?: string; orgId?: string }) =>
      (
        await json<{ key: string }>(
          await app.request(
            "/v1/api-keys",
            {
              method: "POST",
              headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                ...(opts.poolId ? { pool_id: opts.poolId } : {}),
                ...(opts.orgId ? { org_id: opts.orgId } : {}),
              }),
            },
            env,
          ),
        )
      ).key;

    const orgKey = await mintKey({ poolId: pool.id, orgId: org.id });
    const prefer = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${orgKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(prefer.status).toBe(400);
    expect(await json(prefer)).toMatchObject({ error: { code: "strict_pool_required" } });

    const implicit = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${orgKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(implicit.status).toBe(503);
    expect(await json(implicit)).toMatchObject({ error: { code: "no_pool_hosts" } });

    const poolOnlyKey = await mintKey({ poolId: pool.id });
    const forcedPublic = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${poolOnlyKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "public",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(forcedPublic.status).toBe(400);
    expect(await json(forcedPublic)).toMatchObject({ error: { code: "strict_pool_required" } });

    const fallback = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${poolOnlyKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(fallback.status).toBe(400);
    expect(await json(fallback)).toMatchObject({ error: { code: "strict_pool_required" } });

    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });
});
