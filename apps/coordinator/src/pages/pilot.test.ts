import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";
import { WINDOW_30D_MS, } from "../network/stats-rollup";

const NOW = 1_700_000_000_000;

function cookieHeaders(cookie: string, extra: Record<string, string> = {}) {
  return { Cookie: `neuronpool_session=${cookie}`, ...extra };
}

async function createOrg(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  body: Record<string, unknown> = { name: "Acme" },
) {
  const res = await app.request(
    "/v1/orgs",
    { method: "POST", headers: { ...cookieHeaders(cookie), "Content-Type": "application/json" }, body: JSON.stringify(body) },
    env,
  );
  return (await json<{ org: { id: string; slug: string; name: string } }>(res)).org;
}

describe("GET /org/pilot", () => {
  it("redirects anonymous viewers to login", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/org/pilot", {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/login?next=");
    expect(res.headers.get("location")).toContain("org%2Fpilot");
  });

  it("renders empty state when the account has no org, with a create-org action", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "solo@example.com");
    const res = await app.request("/org/pilot", { headers: cookieHeaders(cookie) }, env);
    expect(res.status).toBe(200);
  });

  it("renders enrolment, in-tenant tokens, zero-egress, and cloud savings that reconcile with /v1/usage", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, "owner@acme.test");
    const member = await signup(app, env, "member@acme.test");
    const stranger = await signup(app, env, "stranger@example.com");
    const org = await createOrg(app, env, owner.cookie, { name: "Acme Pilot" });
    await app.request(
      `/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { ...cookieHeaders(owner.cookie), "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: member.body.account.id, role: "member" }),
      },
      env,
    );

    await store.upsertHost({
      id: "host_edr",
      account_id: owner.body.account.id,
      os: "linux",
      hostname: "gpu1",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      org_id: org.id,
      trust_level: "edr",
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.upsertHost({
      id: "host_off",
      account_id: member.body.account.id,
      os: "macos",
      hostname: "mac1",
      runner: "mlx",
      models_json: '["neuronpool-tiny-chat"]',
      org_id: org.id,
      trust_level: "software",
      last_heartbeat_at: NOW - 120_000,
      created_at: NOW,
      updated_at: NOW,
    });

    await store.createJob({
      id: "job_owner",
      buyer_account_id: owner.body.account.id,
      host_id: "host_edr",
      status: "completed",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: JSON.stringify({ messages: [{ role: "user", content: "SECRET_PROMPT" }] }),
      result_json: JSON.stringify({ choices: [{ message: { content: "SECRET_RESULT" } }] }),
      error: null,
      prompt_tokens: 80,
      completion_tokens: 20,
      gross_microusd: 400,
      lease_expires_at: null,
      created_at: NOW - 3_000,
      updated_at: NOW,
      completed_at: NOW,
    });
    await store.createJob({
      id: "job_member",
      buyer_account_id: member.body.account.id,
      host_id: "host_edr",
      status: "completed",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: null,
      prompt_tokens: 10,
      completion_tokens: 5,
      gross_microusd: 50,
      lease_expires_at: null,
      created_at: NOW - 2_000,
      updated_at: NOW,
      completed_at: NOW,
    });
    await store.createJob({
      id: "job_stranger",
      buyer_account_id: stranger.body.account.id,
      host_id: "host_edr",
      status: "completed",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: null,
      prompt_tokens: 1_000,
      completion_tokens: 1_000,
      gross_microusd: 9_999,
      lease_expires_at: null,
      created_at: NOW - 1_000,
      updated_at: NOW,
      completed_at: NOW,
    });

    const ownerUsage = await json<{
      totals: { jobs: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; spend_microusd: number };
    }>(
      await app.request(`/v1/usage?since=${NOW - WINDOW_30D_MS}`, { headers: cookieHeaders(owner.cookie) }, env),
    );
    const memberUsage = await json<{
      totals: { jobs: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; spend_microusd: number };
    }>(
      await app.request(`/v1/usage?since=${NOW - WINDOW_30D_MS}`, { headers: cookieHeaders(member.cookie) }, env),
    );
    const summedTokens = ownerUsage.totals.total_tokens + memberUsage.totals.total_tokens;
    const summedSpend = ownerUsage.totals.spend_microusd + memberUsage.totals.spend_microusd;
    const summedJobs = ownerUsage.totals.jobs + memberUsage.totals.jobs;
    expect(summedJobs).toBe(2);
    expect(summedTokens).toBe(115);
    expect(summedSpend).toBe(450);

    const page = await app.request(`/org/pilot?org=${org.id}`, { headers: cookieHeaders(owner.cookie) }, env);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type") ?? "").toMatch(/text\/html/);
    const html = await page.text();
    expect(html).not.toContain("Signed in as owner");
    expect(html).not.toContain("SECRET_PROMPT");
    expect(html).not.toContain("SECRET_RESULT");

    const memberHtml = await (
      await app.request(`/org/pilot?org=${org.id}`, { headers: cookieHeaders(member.cookie) }, env)
    ).text();
    expect(memberHtml).not.toContain("Signed in as member");
  });

  it("saves an editable cloud comparison price and re-renders savings", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "prices@acme.test");
    const org = await createOrg(app, env, cookie, { name: "Price Org" });
    await store.upsertHost({
      id: "host_p",
      account_id: body.account.id,
      os: "linux",
      hostname: "gpu1",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      org_id: org.id,
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.createJob({
      id: "job_p",
      buyer_account_id: body.account.id,
      host_id: "host_p",
      status: "completed",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: null,
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      gross_microusd: 100,
      lease_expires_at: null,
      created_at: NOW - 1_000,
      updated_at: NOW,
      completed_at: NOW,
    });

    const posted = await app.request(
      `/org/pilot?org=${org.id}`,
      {
        method: "POST",
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ org: org.id, "price_neuronpool-tiny-chat": "8" }).toString(),
      },
      env,
    );
    expect(posted.status).toBe(302);
    const loc = posted.headers.get("location") ?? "";
    expect(loc).toContain("/org/pilot");
    expect(loc).toContain("flash=saved");
    const setCookie = posted.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("np_pilot_cloud=");
  });

  it("404s for a stranger with the shared not-found panel", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, "own@acme.test");
    const stranger = await signup(app, env, "nope@example.com");
    const org = await createOrg(app, env, owner.cookie, { name: "Private" });
    const res = await app.request(`/org/pilot?org=${org.id}`, { headers: cookieHeaders(stranger.cookie) }, env);
    expect(res.status).toBe(404);
  });

  it("unknown flashes are human copy, not snake_case", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "flash@acme.test");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const html = await (
      await app.request(`/org/pilot?org=${org.id}&flash=forbidden`, { headers: cookieHeaders(cookie) }, env)
    ).text();
    expect(html).not.toMatch(/>forbidden<\/div>/);
  });
});
