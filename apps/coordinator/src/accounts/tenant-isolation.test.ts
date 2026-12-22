import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { json, makeApp, signup } from "../test-helpers";
import type { OrgRole } from "../types";

const MODEL = "acme-secure-8b";
const NOW = 2_000_000;

function cookieHeaders(cookie: string, extra: Record<string, string> = {}) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", ...extra };
}

function formHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" };
}

type Harness = ReturnType<typeof makeApp>;
type App = Harness["app"];
type Env = Harness["env"];
type Store = Harness["store"];

async function createOrg(app: App, env: Env, cookie: string, name: string) {
  const res = await app.request(
    "/v1/orgs",
    { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name, plan: "enterprise" }) },
    env,
  );
  expect(res.status).toBe(201);
  return json<{ org: { id: string; slug: string; name: string; role: string } }>(res);
}

async function seedMember(store: Store, orgId: string, accountId: string, role: OrgRole) {
  await store.addOrgMember({ org_id: orgId, account_id: accountId, role, created_at: NOW });
}

function denied(status: number): boolean {
  return status === 404 || status === 403 || status === 409 || status === 401;
}

function expectNotFound(res: Response) {
  expect(res.status).toBe(404);
}

function expectForeignHostJob(res: Response) {
  expect([403, 404]).toContain(res.status);
}

function isTenantBoundRoute(method: string, path: string): boolean {
  if (method === "ALL") return false;
  if (path === "/v1/hosts/:id/distribution") return false;
  return (
    path.startsWith("/v1/orgs/:id") ||
    path.startsWith("/v1/pools/:id") ||
    path === "/v1/api-keys/:id" ||
    path.startsWith("/v1/hosts/:id") ||
    path.startsWith("/v1/jobs/:id") ||
    path.startsWith("/v1/catalog/:id") ||
    path.startsWith("/v1/host/jobs/:id") ||
    path.startsWith("/v1/host/trainings/:id") ||
    path.startsWith("/v1/trainings/:id") ||
    path.startsWith("/v1/videos/:id") ||
    path.startsWith("/org/") ||
    path === "/pools/:id" ||
    path.startsWith("/scim/v2")
  );
}

type Fixture = {
  app: App;
  env: Env;
  store: Store;
  orgA: { id: string; slug: string };
  orgB: { id: string; slug: string };
  cookieA: string;
  cookieB: string;
  accountA: { id: string };
  accountB: { id: string };
  keyA: { id: string; key: string };
  keyB: { id: string; key: string };
  personalKeyA: { id: string; key: string };
  poolA: { id: string };
  personalPoolA: { id: string };
  hostA: { id: string };
  hostB: { id: string };
  hostTokenB: string;
  jobA: { id: string };
  inviteA: { id: string };
  scimUserA: { id: string };
  scimGroupA: { id: string };
  scimTokenB: string;
};

async function seedTenants(): Promise<Fixture> {
  const { app, env, store } = makeApp({ now: () => NOW });
  const a = await signup(app, env, "owner-a@example.com");
  const b = await signup(app, env, "owner-b@example.com");
  const { org: orgA } = await createOrg(app, env, a.cookie, "TenantA");
  const { org: orgB } = await createOrg(app, env, b.cookie, "TenantB");

  const poolARes = await app.request(
    "/v1/pools",
    { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "A-pool", org_id: orgA.id }) },
    env,
  );
  expect(poolARes.status).toBe(201);
  const { pool: poolA } = await json<{ pool: { id: string } }>(poolARes);

  const personalPoolRes = await app.request(
    "/v1/pools",
    { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "A-personal" }) },
    env,
  );
  const { pool: personalPoolA } = await json<{ pool: { id: string } }>(personalPoolRes);

  const keyARes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "a-org", org_id: orgA.id }) },
    env,
  );
  const keyA = await json<{ id: string; key: string }>(keyARes);

  const keyBRes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: cookieHeaders(b.cookie), body: JSON.stringify({ name: "b-org", org_id: orgB.id }) },
    env,
  );
  const keyB = await json<{ id: string; key: string }>(keyBRes);

  const personalKeyARes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "a-personal" }) },
    env,
  );
  const personalKeyA = await json<{ id: string; key: string }>(personalKeyARes);

  const tokenA = await json<{ token: string }>(
    await app.request("/v1/host-tokens", { method: "POST", headers: cookieHeaders(a.cookie) }, env),
  );
  const tokenB = await json<{ token: string }>(
    await app.request("/v1/host-tokens", { method: "POST", headers: cookieHeaders(b.cookie) }, env),
  );
  const hostAuth = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
  const hostA = (
    await json<{ host: { id: string } }>(
      await app.request(
        "/v1/host/register",
        {
          method: "POST",
          headers: hostAuth(tokenA.token),
          body: JSON.stringify({ os: "linux", hostname: "a-box", runner: "llamacpp", models: [MODEL] }),
        },
        env,
      ),
    )
  ).host;
  const hostB = (
    await json<{ host: { id: string } }>(
      await app.request(
        "/v1/host/register",
        {
          method: "POST",
          headers: hostAuth(tokenB.token),
          body: JSON.stringify({ os: "linux", hostname: "b-box", runner: "llamacpp", models: [MODEL] }),
        },
        env,
      ),
    )
  ).host;
  const currentA = await store.getHost(hostA.id);
  const currentB = await store.getHost(hostB.id);
  await store.upsertHost({ ...currentA!, org_id: orgA.id });
  await store.upsertHost({ ...currentB!, org_id: orgB.id });

  await store.upsertOrgModel({
    org_id: orgA.id,
    model_id: MODEL,
    artifacts_json: JSON.stringify({
      gguf: { url: "https://s3.example.test/a.gguf?X-Amz-Signature=a", sha256: "aa".repeat(32), size: 1, source: "s3" },
    }),
    context_length: 8192,
    visibility: "private",
  });
  await store.upsertOrgModel({
    org_id: orgB.id,
    model_id: "beta-secure-8b",
    artifacts_json: JSON.stringify({
      gguf: { url: "https://s3.example.test/b.gguf?X-Amz-Signature=b", sha256: "bb".repeat(32), size: 1, source: "s3" },
    }),
    context_length: 4096,
    visibility: "private",
  });

  await store.createJob({
    id: "job_iso_a",
    buyer_account_id: a.body.account.id,
    host_id: hostA.id,
    status: "leased",
    model: MODEL,
    stream: 0,
    request_json: "{}",
    result_json: null,
    error: null,
    prompt_tokens: null,
    completion_tokens: null,
    gross_microusd: null,
    lease_expires_at: NOW + 60_000,
    created_at: NOW,
    updated_at: NOW,
    completed_at: null,
    pool_id: poolA.id,
    billable: 0,
  });

  await store.appendAuditLog({
    id: "aud_iso_a",
    org_id: orgA.id,
    actor_type: "account",
    actor_id: a.body.account.id,
    action: "org.create",
    target_type: "org",
    target_id: orgA.id,
    ip: null,
    ua: null,
    meta_json: "{}",
    ts: NOW,
  });

  const inviteRes = await app.request(
    `/v1/pools/${poolA.id}/invites`,
    { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ role: "member" }) },
    env,
  );
  expect(inviteRes.status).toBe(201);
  const inviteA = (await json<{ invite: { id: string } }>(inviteRes)).invite;

  await store.createScimUser({
    id: "scim_user_a",
    org_id: orgA.id,
    account_id: a.body.account.id,
    user_name: "owner-a@example.com",
    external_id: "okta-a",
    active: 1,
    created_at: NOW,
    updated_at: NOW,
  });
  await store.createScimGroup({
    id: "scim_group_a",
    org_id: orgA.id,
    display_name: "owners",
    created_at: NOW,
    updated_at: NOW,
  });

  const scimB = await json<{ token: string }>(
    await app.request(`/v1/orgs/${orgB.id}/scim/token`, { method: "POST", headers: cookieHeaders(b.cookie) }, env),
  );

  return {
    app,
    env,
    store,
    orgA,
    orgB,
    cookieA: a.cookie,
    cookieB: b.cookie,
    accountA: a.body.account,
    accountB: b.body.account,
    keyA,
    keyB,
    personalKeyA,
    poolA,
    personalPoolA,
    hostA,
    hostB,
    hostTokenB: tokenB.token,
    jobA: { id: "job_iso_a" },
    inviteA,
    scimUserA: { id: "scim_user_a" },
    scimGroupA: { id: "scim_group_a" },
    scimTokenB: scimB.token,
  };
}

function jsonReq(fx: Fixture, method: string, url: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    fx.app.request(
      url,
      {
        method,
        headers: cookieHeaders(fx.cookieB),
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      fx.env,
    ),
  );
}

function orgPageGet(fx: Fixture, path: string): Promise<Response> {
  return Promise.resolve(
    fx.app.request(`${path}?org=${fx.orgA.id}`, { headers: { Cookie: `neuronpool_session=${fx.cookieB}` } }, fx.env),
  );
}

function orgPagePost(fx: Fixture, path: string): Promise<Response> {
  return Promise.resolve(
    fx.app.request(
      path,
      { method: "POST", headers: formHeaders(fx.cookieB), body: new URLSearchParams({ org: fx.orgA.id }).toString() },
      fx.env,
    ),
  );
}

function scimReq(fx: Fixture, method: string, url: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    fx.app.request(
      url,
      {
        method,
        headers: { Authorization: `Bearer ${fx.scimTokenB}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      fx.env,
    ),
  );
}

function hostReq(fx: Fixture, method: string, url: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    fx.app.request(
      url,
      {
        method,
        headers: { Authorization: `Bearer ${fx.hostTokenB}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      fx.env,
    ),
  );
}

type Probe = {
  route: string;
  run: (fx: Fixture) => Promise<Response>;
  expect?: (res: Response, fx: Fixture) => Promise<void> | void;
};

async function videoOfA(fx: Fixture, rest: string, method = "GET"): Promise<Response> {
  const id = crypto.randomUUID();
  const job = (await fx.store.getJob(fx.jobA.id))!;
  await fx.store.createJob({ ...job, id, kind: "video", status: "completed", completed_at: NOW });
  const ask = (key: string) => fx.app.request(`/v1/videos/video_${id}${rest}`, { method, headers: { Authorization: `Bearer ${key}` } }, fx.env);
  if (!rest && method === "GET") expect((await ask(fx.personalKeyA.key)).status).toBe(200);
  return ask(fx.keyB.key);
}

async function trainingOfA(fx: Fixture): Promise<string> {
  const id = crypto.randomUUID();
  await fx.store.createTraining({ id, account_id: fx.accountA.id, pool_id: fx.personalPoolA.id, name: "Private", method: "sft", base_name: "Small", plan_json: "{}", goal_json: "{}", status: "running", progress: 0, error: null, result_json: null, model_id: null, created_at: NOW, updated_at: NOW, finished_at: null });
  await fx.store.addTrainingComputer({ training_id: id, host_id: fx.hostA.id, account_id: fx.accountA.id, added_at: NOW });
  return id;
}

const askTraining = (method: string, rest: string, body?: unknown) => async (fx: Fixture) => jsonReq(fx, method, `/v1/trainings/${await trainingOfA(fx)}${rest}`, body);

const helpTraining = (method: string, rest: string, body?: unknown) => async (fx: Fixture) => {
  const id = await trainingOfA(fx);
  const file = `${fx.hostA.id}.${"0".repeat(20)}`;
  const send = (computer: string) => hostReq(fx, method, `/v1/host/trainings/${id}${rest.replace(":file", file)}?computer=${computer}`, body);
  expectNotFound(await send(fx.hostA.id));
  return send(fx.hostB.id);
};

const PROBES: Probe[] = [
  { route: "GET /v1/orgs/:id", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}`) },
  { route: "PATCH /v1/orgs/:id", run: (fx) => jsonReq(fx, "PATCH", `/v1/orgs/${fx.orgA.id}`, { name: "Hijack" }) },
  { route: "POST /v1/orgs/:id/members", run: (fx) => jsonReq(fx, "POST", `/v1/orgs/${fx.orgA.id}/members`, { account_id: fx.accountB.id, role: "member" }) },
  { route: "DELETE /v1/orgs/:id/members/:accountId", run: (fx) => jsonReq(fx, "DELETE", `/v1/orgs/${fx.orgA.id}/members/${fx.accountA.id}`) },
  { route: "PATCH /v1/orgs/:id/members/:accountId", run: (fx) => jsonReq(fx, "PATCH", `/v1/orgs/${fx.orgA.id}/members/${fx.accountA.id}`, { role: "admin" }) },
  { route: "GET /v1/orgs/:id/policy", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}/policy`) },
  { route: "PUT /v1/orgs/:id/policy", run: (fx) => jsonReq(fx, "PUT", `/v1/orgs/${fx.orgA.id}/policy`, { max_tokens: 16 }) },
  { route: "GET /v1/orgs/:id/models", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}/models`) },
  { route: "PUT /v1/orgs/:id/models/:modelId", run: (fx) => jsonReq(fx, "PUT", `/v1/orgs/${fx.orgA.id}/models/acme-secure-8b`, { context_length: 4096 }) },
  { route: "DELETE /v1/orgs/:id/models/:modelId", run: (fx) => jsonReq(fx, "DELETE", `/v1/orgs/${fx.orgA.id}/models/${MODEL}`) },
  { route: "PUT /v1/orgs/:id/keys/:keyId/scopes", run: (fx) => jsonReq(fx, "PUT", `/v1/orgs/${fx.orgA.id}/keys/${fx.keyA.id}/scopes`, { scopes: ["chat"] }) },
  { route: "GET /v1/orgs/:id/sso", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}/sso`) },
  { route: "PUT /v1/orgs/:id/sso", run: (fx) => jsonReq(fx, "PUT", `/v1/orgs/${fx.orgA.id}/sso`, { type: "oidc", issuer: "https://idp.example", client_id: "x" }) },
  { route: "POST /v1/orgs/:id/sso/verify-domain", run: (fx) => jsonReq(fx, "POST", `/v1/orgs/${fx.orgA.id}/sso/verify-domain`) },
  { route: "POST /v1/orgs/:id/scim/token", run: (fx) => jsonReq(fx, "POST", `/v1/orgs/${fx.orgA.id}/scim/token`) },
  { route: "DELETE /v1/orgs/:id/scim/token", run: (fx) => jsonReq(fx, "DELETE", `/v1/orgs/${fx.orgA.id}/scim/token`) },
  { route: "GET /v1/orgs/:id/scim", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}/scim`) },
  { route: "GET /v1/orgs/:id/audit", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}/audit`) },
  { route: "GET /v1/orgs/:id/audit/verify", run: (fx) => jsonReq(fx, "GET", `/v1/orgs/${fx.orgA.id}/audit/verify`) },

  { route: "GET /v1/pools/:id", run: (fx) => jsonReq(fx, "GET", `/v1/pools/${fx.poolA.id}`) },
  { route: "POST /v1/pools/:id/hosts", run: (fx) => jsonReq(fx, "POST", `/v1/pools/${fx.poolA.id}/hosts`, { host_id: fx.hostB.id }) },
  { route: "DELETE /v1/pools/:id/hosts/:hostId", run: (fx) => jsonReq(fx, "DELETE", `/v1/pools/${fx.poolA.id}/hosts/${fx.hostA.id}`) },
  { route: "PATCH /v1/pools/:id", run: (fx) => jsonReq(fx, "PATCH", `/v1/pools/${fx.poolA.id}`, { name: "Stolen" }) },
  { route: "DELETE /v1/pools/:id", run: (fx) => jsonReq(fx, "DELETE", `/v1/pools/${fx.poolA.id}`) },
  { route: "POST /v1/pools/:id/invites", run: (fx) => jsonReq(fx, "POST", `/v1/pools/${fx.poolA.id}/invites`, { role: "member" }) },
  { route: "GET /v1/pools/:id/invites", run: (fx) => jsonReq(fx, "GET", `/v1/pools/${fx.poolA.id}/invites`) },
  { route: "PUT /v1/pools/:id/my-credits", run: (fx) => jsonReq(fx, "PUT", `/v1/pools/${fx.poolA.id}/my-credits`, { spend: true }) },
  { route: "GET /v1/pools/:id/export", run: (fx) => jsonReq(fx, "GET", `/v1/pools/${fx.poolA.id}/export`) },
  { route: "DELETE /v1/pools/:id/invites/:inviteId", run: (fx) => jsonReq(fx, "DELETE", `/v1/pools/${fx.poolA.id}/invites/${fx.inviteA.id}`) },
  { route: "DELETE /v1/pools/:id/members/:accountId", run: (fx) => jsonReq(fx, "DELETE", `/v1/pools/${fx.poolA.id}/members/${fx.accountA.id}`) },
  { route: "PATCH /v1/pools/:id/members/:accountId", run: (fx) => jsonReq(fx, "PATCH", `/v1/pools/${fx.poolA.id}/members/${fx.accountA.id}`, { role: "admin" }) },
  { route: "GET /pools/:id", run: (fx) => Promise.resolve(fx.app.request(`/pools/${fx.poolA.id}`, { headers: { Cookie: `neuronpool_session=${fx.cookieB}` } }, fx.env)) },
  { route: "POST /v1/pools/:id/split-mode", run: (fx) => jsonReq(fx, "POST", `/v1/pools/${fx.poolA.id}/split-mode`, { split_mode: "equal" }) },

  { route: "DELETE /v1/api-keys/:id", run: (fx) => jsonReq(fx, "DELETE", `/v1/api-keys/${fx.keyA.id}`) },
  { route: "PATCH /v1/api-keys/:id", run: (fx) => jsonReq(fx, "PATCH", `/v1/api-keys/${fx.keyA.id}`, { rpm: 5 }) },
  { route: "PATCH /v1/hosts/:id", run: (fx) => jsonReq(fx, "PATCH", `/v1/hosts/${fx.hostA.id}`, { name: "Mine" }) },
  { route: "POST /v1/hosts/:id/sell-idle", run: (fx) => jsonReq(fx, "POST", `/v1/hosts/${fx.hostA.id}/sell-idle`, { sell_idle: 1 }) },
  { route: "POST /v1/hosts/:id/revoke", run: (fx) => jsonReq(fx, "POST", `/v1/hosts/${fx.hostA.id}/revoke`) },
  { route: "POST /v1/hosts/:id/models", run: (fx) => jsonReq(fx, "POST", `/v1/hosts/${fx.hostA.id}/models`, { repo: "lmstudio-community/SmolLM2-135M-Instruct-GGUF" }) },
  { route: "POST /v1/hosts/:id/models/remove", run: (fx) => jsonReq(fx, "POST", `/v1/hosts/${fx.hostA.id}/models/remove`, { model: "a/b" }) },
  { route: "POST /v1/hosts/:id/models/retry", run: (fx) => jsonReq(fx, "POST", `/v1/hosts/${fx.hostA.id}/models/retry`, { model: "a/b" }) },
  { route: "GET /v1/trainings/:id", run: askTraining("GET", "") },
  { route: "POST /v1/trainings/:id/share", run: askTraining("POST", "/share", { pool: null }) },
  { route: "POST /v1/trainings/:id/finish", run: askTraining("POST", "/finish", {}) },
  { route: "POST /v1/trainings/:id/stop", run: askTraining("POST", "/stop", {}) },
  { route: "POST /v1/trainings/:id/remove", run: askTraining("POST", "/remove", {}) },
  { route: "POST /v1/trainings/:id/computers", run: async (fx) => askTraining("POST", "/computers", { computer: fx.hostB.id })(fx) },
  { route: "POST /v1/trainings/:id/computers/remove", run: async (fx) => askTraining("POST", "/computers/remove", { computer: fx.hostA.id })(fx) },
  { route: "GET /v1/trainings/:id/files/:name", run: askTraining("GET", "/files/examples.jsonl") },
  { route: "GET /v1/host/trainings/:id", run: helpTraining("GET", "") },
  { route: "POST /v1/host/trainings/:id/say", run: helpTraining("POST", "/say", { say: "busy" }) },
  { route: "GET /v1/host/trainings/:id/files/:file", run: helpTraining("GET", "/files/:file") },
  { route: "PUT /v1/host/trainings/:id/files/:file", run: helpTraining("PUT", "/files/:file", {}) },
  { route: "POST /v1/host/trainings/:id/files/:file/begin", run: helpTraining("POST", "/files/:file/begin", {}) },
  { route: "PUT /v1/host/trainings/:id/files/:file/pieces/:number", run: helpTraining("PUT", "/files/:file/pieces/1", {}) },
  { route: "POST /v1/host/trainings/:id/files/:file/end", run: helpTraining("POST", "/files/:file/end", {}) },
  { route: "GET /v1/videos/:id", run: (fx) => videoOfA(fx, "") },
  { route: "DELETE /v1/videos/:id", run: (fx) => videoOfA(fx, "", "DELETE") },
  { route: "GET /v1/videos/:id/content", run: (fx) => videoOfA(fx, "/content") },
  {
    route: "PUT /v1/host/jobs/:id/files/:number",
    run: (fx) => hostReq(fx, "PUT", `/v1/host/jobs/${fx.jobA.id}/files/0`, {}),
    expect: (res) => expectForeignHostJob(res),
  },
  {
    route: "GET /v1/host/jobs/:id/sound/:sound",
    run: (fx) => hostReq(fx, "GET", `/v1/host/jobs/${fx.jobA.id}/sound/${crypto.randomUUID()}`),
    expect: (res) => expectForeignHostJob(res),
  },
  { route: "GET /v1/jobs/:id/verification", run: (fx) => jsonReq(fx, "GET", `/v1/jobs/${fx.jobA.id}/verification`) },
  { route: "GET /v1/jobs/:id/proof", run: (fx) => jsonReq(fx, "GET", `/v1/jobs/${fx.jobA.id}/proof`) },
  {
    route: "GET /v1/catalog/:id/artifacts",
    run: (fx) =>
      Promise.resolve(
        fx.app.request(`/v1/catalog/${MODEL}/artifacts?platform=gguf&host_id=${fx.hostB.id}`, { headers: { Authorization: `Bearer ${fx.hostTokenB}` } }, fx.env),
      ),
  },
  {
    route: "POST /v1/host/jobs/:id/start",
    run: (fx) => hostReq(fx, "POST", `/v1/host/jobs/${fx.jobA.id}/start`),
    expect: (res) => expectForeignHostJob(res),
  },
  {
    route: "GET /v1/host/jobs/:id/line",
    run: (fx) => hostReq(fx, "GET", `/v1/host/jobs/${fx.jobA.id}/line`),
    expect: (res) => expectForeignHostJob(res),
  },
  {
    route: "POST /v1/host/jobs/:id/push",
    run: (fx) => hostReq(fx, "POST", `/v1/host/jobs/${fx.jobA.id}/push`, { content: "x" }),
    expect: (res) => expectForeignHostJob(res),
  },
  {
    route: "POST /v1/host/jobs/:id/complete",
    run: (fx) => hostReq(fx, "POST", `/v1/host/jobs/${fx.jobA.id}/complete`, { result: {} }),
    expect: (res) => expectForeignHostJob(res),
  },
  {
    route: "POST /v1/host/jobs/:id/fail",
    run: (fx) => hostReq(fx, "POST", `/v1/host/jobs/${fx.jobA.id}/fail`, { error: "x" }),
    expect: (res) => expectForeignHostJob(res),
  },

  { route: "GET /org/settings", run: (fx) => orgPageGet(fx, "/org/settings") },
  { route: "POST /org/settings", run: (fx) => orgPagePost(fx, "/org/settings") },
  { route: "GET /org/members", run: (fx) => orgPageGet(fx, "/org/members") },
  { route: "POST /org/members", run: (fx) => orgPagePost(fx, "/org/members") },
  { route: "GET /org/sso", run: (fx) => orgPageGet(fx, "/org/sso") },
  { route: "POST /org/sso", run: (fx) => orgPagePost(fx, "/org/sso") },
  { route: "POST /org/sso/verify-domain", run: (fx) => orgPagePost(fx, "/org/sso/verify-domain") },
  { route: "GET /org/scim", run: (fx) => orgPageGet(fx, "/org/scim") },
  { route: "POST /org/scim", run: (fx) => orgPagePost(fx, "/org/scim") },
  { route: "GET /org/edr", run: (fx) => orgPageGet(fx, "/org/edr") },
  { route: "POST /org/edr", run: (fx) => orgPagePost(fx, "/org/edr") },
  { route: "POST /org/edr/verify", run: (fx) => orgPagePost(fx, "/org/edr/verify") },
  { route: "GET /org/policy", run: (fx) => orgPageGet(fx, "/org/policy") },
  { route: "POST /org/policy", run: (fx) => orgPagePost(fx, "/org/policy") },
  { route: "GET /org/models", run: (fx) => orgPageGet(fx, "/org/models") },
  { route: "POST /org/models", run: (fx) => orgPagePost(fx, "/org/models") },
  { route: "GET /org/audit", run: (fx) => orgPageGet(fx, "/org/audit") },
  { route: "GET /org/pilot", run: (fx) => orgPageGet(fx, "/org/pilot") },
  {
    route: "POST /org/pilot",
    run: (fx) => orgPagePost(fx, "/org/pilot"),
    expect: (res, fx) => {
      expect([302, 303, 307, 308, 404]).toContain(res.status);
      const loc = res.headers.get("location") ?? "";
      expect(loc).not.toContain(fx.orgA.id);
    },
  },

  {
    route: "GET /scim/v2/Users",
    run: (fx) => scimReq(fx, "GET", "/scim/v2/Users"),
    expect: async (res, fx) => {
      expect(res.status).toBe(200);
      const body = await json<{ Resources: Array<{ id: string }> }>(res);
      expect((body.Resources ?? []).some((u) => u.id === fx.scimUserA.id)).toBe(false);
    },
  },
  {
    route: "POST /scim/v2/Users",
    run: (fx) => scimReq(fx, "POST", "/scim/v2/Users", { userName: "b-only@example.com", active: true }),
    expect: async (res, fx) => {
      expect([200, 201, 403]).toContain(res.status);
      if (res.status === 403) {
        expect((await fx.store.listScimUsers(fx.orgA.id)).some((u) => u.user_name === "b-only@example.com")).toBe(false);
        return;
      }
      const created = await json<{ id: string }>(res);
      const aUsers = await fx.store.listScimUsers(fx.orgA.id);
      expect(aUsers.some((u) => u.id === created.id)).toBe(false);
      expect(aUsers.some((u) => u.user_name === "b-only@example.com")).toBe(false);
    },
  },
  { route: "GET /scim/v2/Users/:id", run: (fx) => scimReq(fx, "GET", `/scim/v2/Users/${fx.scimUserA.id}`) },
  { route: "PUT /scim/v2/Users/:id", run: (fx) => scimReq(fx, "PUT", `/scim/v2/Users/${fx.scimUserA.id}`, { userName: "stolen", active: true }) },
  { route: "PATCH /scim/v2/Users/:id", run: (fx) => scimReq(fx, "PATCH", `/scim/v2/Users/${fx.scimUserA.id}`, { Operations: [{ op: "Replace", path: "active", value: false }] }) },
  { route: "DELETE /scim/v2/Users/:id", run: (fx) => scimReq(fx, "DELETE", `/scim/v2/Users/${fx.scimUserA.id}`) },
  {
    route: "GET /scim/v2/Groups",
    run: (fx) => scimReq(fx, "GET", "/scim/v2/Groups"),
    expect: async (res, fx) => {
      expect(res.status).toBe(200);
      const body = await json<{ Resources: Array<{ id: string }> }>(res);
      expect((body.Resources ?? []).some((g) => g.id === fx.scimGroupA.id)).toBe(false);
    },
  },
  {
    route: "POST /scim/v2/Groups",
    run: (fx) => scimReq(fx, "POST", "/scim/v2/Groups", { displayName: "b-group" }),
    expect: async (res, fx) => {
      expect([200, 201]).toContain(res.status);
      const created = await json<{ id: string }>(res);
      const aGroups = await fx.store.listScimGroups(fx.orgA.id);
      expect(aGroups.some((g) => g.id === created.id)).toBe(false);
    },
  },
  { route: "GET /scim/v2/Groups/:id", run: (fx) => scimReq(fx, "GET", `/scim/v2/Groups/${fx.scimGroupA.id}`) },
  { route: "PUT /scim/v2/Groups/:id", run: (fx) => scimReq(fx, "PUT", `/scim/v2/Groups/${fx.scimGroupA.id}`, { displayName: "stolen" }) },
  { route: "PATCH /scim/v2/Groups/:id", run: (fx) => scimReq(fx, "PATCH", `/scim/v2/Groups/${fx.scimGroupA.id}`, { Operations: [] }) },
  { route: "DELETE /scim/v2/Groups/:id", run: (fx) => scimReq(fx, "DELETE", `/scim/v2/Groups/${fx.scimGroupA.id}`) },
];

describe("tenant-bound route coverage", () => {
  it("fails when a tenant-bound route is added without an isolation probe", () => {
    const app = createApp();
    const bound = app.routes
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => {
        const [method, path] = key.split(" ");
        return isTenantBoundRoute(method ?? "", path ?? "");
      })
      .sort();
    const covered = [...new Set(PROBES.map((p) => p.route))].sort();
    expect(covered).toEqual(bound);
  });
});

describe("cross-org denial", () => {
  it("returns 404/denied for org A's resources when called as org B", async () => {
    const fx = await seedTenants();
    const failures: string[] = [];
    for (const probe of PROBES) {
      const res = await probe.run(fx);
      try {
        if (probe.expect) await probe.expect(res, fx);
        else {
          expectNotFound(res);
          expect(res.status).not.toBe(200);
          expect(res.status).not.toBe(201);
        }
      } catch (err) {
        failures.push(`${probe.route} → ${res.status}: ${(err as Error).message}`);
      }
    }
    expect(failures).toEqual([]);

    expect((await fx.store.getOrg(fx.orgA.id))?.name).toBe("TenantA");
    expect(await fx.store.getPool(fx.poolA.id)).toBeTruthy();
    expect((await fx.store.listApiKeys(fx.accountA.id)).some((k) => k.id === fx.keyA.id && !k.revoked_at)).toBe(true);
    expect((await fx.store.getHost(fx.hostA.id))?.revoked_at ?? null).toBeNull();
    expect(await fx.store.getJob(fx.jobA.id)).toBeTruthy();
    expect(await fx.store.getScimUser(fx.scimUserA.id)).toBeTruthy();
    expect(await fx.store.getOrgModel(fx.orgA.id, MODEL)).toBeTruthy();
  });

  it("omits org A's key/pool/host/job/audit/models from org B lists", async () => {
    const fx = await seedTenants();
    const h = cookieHeaders(fx.cookieB);

    const orgs = await json<{ orgs: Array<{ id: string }> }>(await fx.app.request("/v1/orgs", { headers: h }, fx.env));
    expect(orgs.orgs.map((o) => o.id)).toContain(fx.orgB.id);
    expect(orgs.orgs.map((o) => o.id)).not.toContain(fx.orgA.id);

    const pools = await json<{ pools: Array<{ id: string }> }>(await fx.app.request("/v1/pools", { headers: h }, fx.env));
    expect(pools.pools.map((p) => p.id)).not.toContain(fx.poolA.id);
    expect(pools.pools.map((p) => p.id)).not.toContain(fx.personalPoolA.id);

    const keys = await json<{ keys: Array<{ id: string; org_id: string | null }> }>(
      await fx.app.request("/v1/api-keys", { headers: h }, fx.env),
    );
    expect(keys.keys.map((k) => k.id)).not.toContain(fx.keyA.id);
    expect(keys.keys.map((k) => k.id)).not.toContain(fx.personalKeyA.id);

    const hosts = await json<{ hosts: Array<{ id: string }> }>(await fx.app.request("/v1/hosts", { headers: h }, fx.env));
    expect(hosts.hosts.map((x) => x.id)).not.toContain(fx.hostA.id);
    expect(hosts.hosts.map((x) => x.id)).toContain(fx.hostB.id);

    const usage = await json<{ jobs: Array<{ id: string }> }>(await fx.app.request("/v1/usage", { headers: h }, fx.env));
    expect(usage.jobs.some((j) => j.id === fx.jobA.id)).toBe(false);

    const modelsB = await json<{ data: Array<{ id: string }> }>(
      await fx.app.request("/v1/models", { headers: { Authorization: `Bearer ${fx.keyB.key}` } }, fx.env),
    );
    expect(modelsB.data.map((m) => m.id)).not.toContain(MODEL);
    expect(modelsB.data.map((m) => m.id)).toContain("beta-secure-8b");

    const auditA = await fx.app.request(`/v1/orgs/${fx.orgA.id}/audit`, { headers: h }, fx.env);
    expectNotFound(auditA);
  });
});

describe("personal vs org scoping", () => {
  it("keeps personal keys/pools disjoint from org-scoped ones, including same-account", async () => {
    const fx = await seedTenants();

    const modelsPersonal = await json<{ data: Array<{ id: string }> }>(
      await fx.app.request("/v1/models", { headers: { Authorization: `Bearer ${fx.personalKeyA.key}` } }, fx.env),
    );
    expect(modelsPersonal.data.map((m) => m.id)).not.toContain(MODEL);

    const modelsOrg = await json<{ data: Array<{ id: string; visibility?: string }> }>(
      await fx.app.request("/v1/models", { headers: { Authorization: `Bearer ${fx.keyA.key}` } }, fx.env),
    );
    expect(modelsOrg.data.find((m) => m.id === MODEL)).toMatchObject({ visibility: "private" });
    expect(modelsOrg.data.map((m) => m.id)).not.toContain("beta-secure-8b");

    const keysA = await json<{ keys: Array<{ id: string; org_id: string | null }> }>(
      await fx.app.request("/v1/api-keys", { headers: cookieHeaders(fx.cookieA) }, fx.env),
    );
    expect(keysA.keys.find((k) => k.id === fx.keyA.id)?.org_id).toBe(fx.orgA.id);
    expect(keysA.keys.find((k) => k.id === fx.personalKeyA.id)?.org_id ?? null).toBeNull();

    const poolsA = await json<{ pools: Array<{ id: string; org_id: string | null }> }>(
      await fx.app.request("/v1/pools", { headers: cookieHeaders(fx.cookieA) }, fx.env),
    );
    expect(poolsA.pools.find((p) => p.id === fx.poolA.id)?.org_id).toBe(fx.orgA.id);
    expect(poolsA.pools.find((p) => p.id === fx.personalPoolA.id)?.org_id ?? null).toBeNull();

    const asBPersonalPool = await fx.app.request(`/v1/pools/${fx.personalPoolA.id}`, { headers: cookieHeaders(fx.cookieB) }, fx.env);
    expectNotFound(asBPersonalPool);

    const mintOnA = await fx.app.request(
      "/v1/api-keys",
      { method: "POST", headers: cookieHeaders(fx.cookieB), body: JSON.stringify({ name: "steal", org_id: fx.orgA.id }) },
      fx.env,
    );
    expect(mintOnA.status).toBe(403);

    const poolOnA = await fx.app.request(
      "/v1/pools",
      { method: "POST", headers: cookieHeaders(fx.cookieB), body: JSON.stringify({ name: "steal", org_id: fx.orgA.id }) },
      fx.env,
    );
    expect(poolOnA.status).toBe(403);
  });
});

describe("RBAC roles", () => {
  it("enforces owner/admin/member/auditor on org A's resources", async () => {
    const { app, env, store } = makeApp();
    const owner = await signup(app, env, "rbac-owner@example.com");
    const admin = await signup(app, env, "rbac-admin@example.com");
    const member = await signup(app, env, "rbac-member@example.com");
    const auditor = await signup(app, env, "rbac-auditor@example.com");
    const { org } = await createOrg(app, env, owner.cookie, "RbacCo");
    await seedMember(store, org.id, admin.body.account.id, "admin");
    await seedMember(store, org.id, member.body.account.id, "member");
    await seedMember(store, org.id, auditor.body.account.id, "auditor");

    const as = (cookie: string) => cookieHeaders(cookie);

    expect((await app.request(`/v1/orgs/${org.id}`, { headers: as(owner.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}`, { headers: as(admin.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}`, { headers: as(member.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}`, { headers: as(auditor.cookie) }, env)).status).toBe(200);

    expect(
      (await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: as(owner.cookie), body: JSON.stringify({ name: "Owned" }) }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: as(admin.cookie), body: JSON.stringify({ name: "Admined" }) }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: as(member.cookie), body: JSON.stringify({ name: "Nope" }) }, env)).status,
    ).toBe(403);
    expect(
      (await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: as(auditor.cookie), body: JSON.stringify({ name: "Nope" }) }, env)).status,
    ).toBe(403);

    expect((await app.request(`/v1/orgs/${org.id}/audit`, { headers: as(owner.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}/audit`, { headers: as(admin.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}/audit`, { headers: as(auditor.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}/audit`, { headers: as(member.cookie) }, env)).status).toBe(403);

    expect(
      (await app.request("/v1/api-keys", { method: "POST", headers: as(member.cookie), body: JSON.stringify({ name: "m", org_id: org.id }) }, env)).status,
    ).toBe(200);
    expect(
      (await app.request("/v1/api-keys", { method: "POST", headers: as(auditor.cookie), body: JSON.stringify({ name: "a", org_id: org.id }) }, env)).status,
    ).toBe(403);

    expect(
      (await app.request(`/v1/orgs/${org.id}/policy`, { method: "PUT", headers: as(admin.cookie), body: JSON.stringify({ max_tokens: 32 }) }, env)).status,
    ).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}/policy`, { headers: as(member.cookie) }, env)).status).toBe(200);
    expect((await app.request(`/v1/orgs/${org.id}/policy`, { headers: as(auditor.cookie) }, env)).status).toBe(200);
    expect(
      (await app.request(`/v1/orgs/${org.id}/policy`, { method: "PUT", headers: as(member.cookie), body: JSON.stringify({ max_tokens: 8 }) }, env)).status,
    ).toBe(403);
    expect(
      (await app.request(`/v1/orgs/${org.id}/policy`, { method: "PUT", headers: as(auditor.cookie), body: JSON.stringify({ max_tokens: 8 }) }, env)).status,
    ).toBe(403);

    expect(
      (await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: as(member.cookie), body: JSON.stringify({ account_id: auditor.body.account.id, role: "member" }) }, env)).status,
    ).toBe(403);
    expect(
      (await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: as(auditor.cookie), body: JSON.stringify({ account_id: member.body.account.id, role: "member" }) }, env)).status,
    ).toBe(403);
  });
});

describe("host-job foreign status", () => {
  it("never lets org B's host complete org A's job", async () => {
    const fx = await seedTenants();
    for (const path of ["start", "push", "complete", "fail"] as const) {
      const res = await hostReq(
        fx,
        "POST",
        `/v1/host/jobs/${fx.jobA.id}/${path}`,
        path === "push" ? { content: "x" } : path === "fail" ? { error: "x" } : { result: {} },
      );
      expect(denied(res.status)).toBe(true);
      expect(res.status).not.toBe(200);
    }
    const job = await fx.store.getJob(fx.jobA.id);
    expect(job?.status).toBe("leased");
    expect(job?.host_id).toBe(fx.hostA.id);
  });
});
