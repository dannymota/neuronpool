import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

async function apiKey(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  poolId?: string,
  orgId?: string,
) {
  const keyRes = await app.request(
    "/v1/api-keys",
    {
      method: "POST",
      headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(poolId ? { pool_id: poolId } : {}),
        ...(orgId ? { org_id: orgId } : {}),
      }),
    },
    env,
  );
  return (await json<{ key: string }>(keyRes)).key;
}

describe("POST /v1/responses strict_pool from bound pool", () => {
  it("rejects public and prefer-pool on a pool-only key bound to a strict org", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "resp-pool-org@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-resp-pool-org", now);

    const org = await store.createOrg({
      id: "org_strict_resp_pool",
      slug: "strict-resp-pool",
      name: "Strict Resp Pool",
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

    const poolOnlyKey = await apiKey(app, env, cookie, pool.id);
    for (const route of ["public", "prefer-pool"] as const) {
      const res = await app.request(
        "/v1/responses",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${poolOnlyKey}`,
            "Content-Type": "application/json",
            "X-NeuronPool-Route": route,
          },
          body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
        },
        env,
      );
      expect(res.status, route).toBe(400);
      expect(await json(res)).toMatchObject({ error: { code: "strict_pool_required" } });
    }

    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });
});
