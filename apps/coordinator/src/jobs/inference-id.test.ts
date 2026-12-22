import { describe, expect, it } from "vitest";
import { MemoryJobHub } from "./job-hub";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job.id;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

describe("Inference-Id header", () => {
  it("sets Inference-Id to the job id on a non-streaming hub wait", async () => {
    const hub = new MemoryJobHub();
    const pending = hub.wait("job-abc", false, 5_000);
    await hub.complete("job-abc", { id: "job-abc", choices: [{ message: { content: "ok" } }] });
    const res = await pending;
    expect(res.headers.get("Inference-Id")).toBe("job-abc");
  });

  it("sets Inference-Id to the job id on a streaming hub wait", async () => {
    const hub = new MemoryJobHub();
    const pending = hub.wait("job-xyz", true, 5_000);
    await hub.push("job-xyz", "hi");
    await hub.complete("job-xyz", { id: "job-xyz" });
    const res = await pending;
    expect(res.headers.get("Inference-Id")).toBe("job-xyz");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await res.text();
  });

  it("echoes Inference-Id = job id on a non-streaming /v1/chat/completions response", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "inf-id-json@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-inf-json", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("Inference-Id")).toBe(jobId);
  });

  it("echoes Inference-Id = job id on a streaming /v1/chat/completions response", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "inf-id-sse@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-inf-sse", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hel" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("Inference-Id")).toBe(jobId);
    expect(await res.text()).toContain("[DONE]");
  });
});
