import { describe, expect, it } from "vitest";
import { hourBucket } from "./demand";
import { json, makeApp, signup } from "../test-helpers";

const NOW = 1_700_000_000_000;
const HOUR = hourBucket(NOW);

async function linuxHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  hardware = { ram_gb: 16, gpus: [] as unknown[] },
) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        os: "linux",
        hostname: "box",
        runner: "llamacpp",
        models: ["neuronpool-tiny-chat"],
        hardware,
      }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

describe("GET /v1/host/recommendations", () => {
  it("401s without a host token", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/host/recommendations", {}, env);
    expect(res.status).toBe(401);
  });

  it("returns undersupplied models that fit this host's RAM", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "host-recs@example.com");
    const { token, host } = await linuxHost(app, env, cookie, { ram_gb: 16, gpus: [] });

    await store.saveModelDemand([{
      model: "llama-3.1-8b-instruct",
      hour: HOUR,
      requests: 7,
      unmet: 7,
      queue_depth: 2,
      updated_at: NOW,
    }]);
    await store.saveModelDemand([{
      model: "qwen3-30b-a3b",
      hour: HOUR,
      requests: 12,
      unmet: 12,
      queue_depth: 4,
      updated_at: NOW,
    }]);

    const res = await app.request(
      `/v1/host/recommendations?host_id=${host.id}`,
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    );
    expect(res.status).toBe(200);
    const body = await json<{
      host_id: string;
      ram_gb: number;
      recommendations: Array<{ model: string; unmet: number; fits_ram: boolean }>;
    }>(res);
    expect(body.host_id).toBe(host.id);
    expect(body.ram_gb).toBe(16);
    expect(body.recommendations.map((r) => r.model)).toEqual(["llama-3.1-8b-instruct"]);
    expect(body.recommendations[0]).toMatchObject({ unmet: 7, fits_ram: true, min_ram_gb: 8 });
    expect(JSON.stringify(body)).not.toMatch(/prompt|response|SECRET_/i);
  });

  it("404s a host owned by another account", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const a = await signup(app, env, "a-recs@example.com");
    const b = await signup(app, env, "b-recs@example.com");
    const { host } = await linuxHost(app, env, a.cookie);
    const { token: tokenB } = await linuxHost(app, env, b.cookie);
    const res = await app.request(
      `/v1/host/recommendations?host_id=${host.id}`,
      { headers: { Authorization: `Bearer ${tokenB}` } },
      env,
    );
    expect(res.status).toBe(404);
  });

  it("surfaces a dashboard hint for models the host can serve", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "dash-recs@example.com");
    await linuxHost(app, env, cookie, { ram_gb: 16, gpus: [] });
    await store.saveModelDemand([{
      model: "llama-3.1-8b-instruct",
      hour: HOUR,
      requests: 5,
      unmet: 5,
      queue_depth: 1,
      updated_at: NOW,
    }]);
    const dash = await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(dash.status).toBe(200);
    const page = await dash.text();
    expect(page).toContain("llama-3.1-8b-instruct");
    expect(page).not.toContain("unmet 5");
    expect(page).not.toContain("min_ram_gb");
  });
});
