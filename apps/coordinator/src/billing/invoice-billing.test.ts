import { describe, expect, it } from "vitest";
import { creditAccount } from "./metering";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string, model = "neuronpool-tiny-chat") {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: [model] }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function mintKey(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
): Promise<string> {
  const keyRes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
    env,
  );
  return (await json<{ key: string }>(keyRes)).key;
}

describe("invoice billing mode", () => {
  it("lets an invoice account run a job with no prepaid balance when under the cap", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "invoice-ok@example.com");
    expect(await store.getBalance(body.account.id)).toBe(0);
    await store.updateAccount(body.account.id, { billing_mode: "invoice", monthly_cap_microusd: 10_000_000 }, Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = await mintKey(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );

    let leased: { job: { id: string } | null } = { job: null };
    for (let i = 0; i < 40; i++) {
      const lease = await app.request(
        "/v1/host/lease",
        { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) },
        env,
      );
      leased = await json<{ job: { id: string } | null }>(lease);
      if (leased.job?.id) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(leased.job?.id).toBeTruthy();
    await app.request(
      `/v1/host/jobs/${leased.job!.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: leased.job!.id, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
      },
      env,
    );
    const completion = await pending;
    expect(completion.status).toBe(200);
    expect(await json(completion)).toMatchObject({
      choices: [{ message: { content: "hello" } }],
    });
  });

  it("returns 402 invoice_cap when the job would exceed the monthly cap", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "invoice-cap@example.com");
    await store.updateAccount(body.account.id, { billing_mode: "invoice", monthly_cap_microusd: 1 }, Date.now());
    await linuxHost(app, env, (await signup(app, env, "seller-invoice-cap@example.com")).cookie);
    const apiKey = await mintKey(app, env, cookie);
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(402);
    expect(await json(res)).toMatchObject({ error: { code: "invoice_cap", type: "insufficient_quota" } });
  });

  it("keeps prepaid 402 insufficient_credits when the account has no credits", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "prepaid-402@example.com");
    expect((await store.getAccountById(body.account.id))?.billing_mode).toBe("prepaid");
    expect(await store.getBalance(body.account.id)).toBe(0);
    await linuxHost(app, env, (await signup(app, env, "seller-prepaid-402@example.com")).cookie);
    const apiKey = await mintKey(app, env, cookie);
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(402);
    expect(await json(res)).toMatchObject({
      error: { code: "insufficient_credits", type: "insufficient_quota" },
    });
  });

  it("still 402s a prepaid account after a tiny credit_pack that cannot cover the reserve", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "prepaid-tiny@example.com");
    await creditAccount(store, body.account.id, 1, "credit_pack", "tiny", Date.now());
    await linuxHost(app, env, (await signup(app, env, "seller-prepaid-tiny@example.com")).cookie, "gpt-oss-20b");
    const apiKey = await mintKey(app, env, cookie);
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gpt-oss-20b",
          max_tokens: 32000,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env,
    );
    expect(res.status).toBe(402);
    expect(await json(res)).toMatchObject({ error: { code: "insufficient_credits", type: "insufficient_quota" } });
  });
});
