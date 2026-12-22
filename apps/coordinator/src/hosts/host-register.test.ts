import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";

describe("POST /v1/host/register ownership", () => {
  it("refuses another account's host id and never re-keys or pools the victim's host", async () => {
    const { app, env, store } = makeApp();
    const tokenFor = async (email: string) => {
      const { cookie } = await signup(app, env, email);
      const { token } = await json<{ token: string }>(
        await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
      );
      return { cookie, auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
    };
    const victim = await tokenFor("victim@example.com");
    const attacker = await tokenFor("attacker@example.com");
    const { host } = await json<{ host: { id: string } }>(
      await app.request(
        "/v1/host/register",
        {
          method: "POST",
          headers: victim.auth,
          body: JSON.stringify({ runner: "llamacpp", models: ["m"], sign_pubkey: "victim-sign", seal_pubkey: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=" }),
        },
        env,
      ),
    );
    const before = await store.getHost(host.id);

    const pool = await json<{ pool: { id: string } }>(
      await app.request(
        "/v1/pools",
        {
          method: "POST",
          headers: { Cookie: `neuronpool_session=${attacker.cookie}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "free compute" }),
        },
        env,
      ),
    );
    const hijack = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: attacker.auth,
        body: JSON.stringify({
          host_id: host.id,
          runner: "llamacpp",
          models: ["evil"],
          sign_pubkey: "attacker-sign",
          seal_pubkey: "AgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4fICE=",
          pool_id: pool.pool?.id,
        }),
      },
      env,
    );
    expect(hijack.status).toBe(403);
    const after = await store.getHost(host.id);
    expect(after).toMatchObject({
      account_id: before!.account_id,
      sign_pubkey: "victim-sign",
      seal_pubkey: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=",
      models_json: before!.models_json,
    });
    if (pool.pool?.id) expect(await store.listPoolHosts(pool.pool.id)).not.toContain(host.id);

    const again = await app.request(
      "/v1/host/register",
      { method: "POST", headers: victim.auth, body: JSON.stringify({ host_id: host.id, runner: "llamacpp", models: ["m2"], sign_pubkey: "victim-sign", seal_pubkey: before!.seal_pubkey }) },
      env,
    );
    expect(again.status).toBe(200);
  });
});
