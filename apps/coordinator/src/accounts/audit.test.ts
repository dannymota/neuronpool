import { describe, expect, it } from "vitest";
import {
  auditAfterRequest,
  auditEventPublic,
  canonicalAuditRow,
  classifyAuditRequest,
  formatAuditCsv,
  formatAuditJsonl,
  formatSiemHec,
  formatSiemWebhook,
  hashAuditRow,
  isHotInferencePath,
  nextAuditTs,
  orgIdFromLocation,
  pushSiemBatch,
  recordAudit,
  sanitizeMeta,
  shouldAuditStatus,
  siemAuthHeader,
  siemHecBody,
  verifyAuditChain,
} from "./audit";
import { json, makeApp, signup } from "../test-helpers";
import { MemoryNeuronpoolStore } from "../storage/memory-store";

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

describe("audit classify + hot path", () => {
  it("skips inference, host-protocol, and Poe paths", () => {
    expect(isHotInferencePath("/v1/chat/completions")).toBe(true);
    expect(isHotInferencePath("/v1/completions")).toBe(true);
    expect(isHotInferencePath("/v1/embeddings")).toBe(true);
    expect(isHotInferencePath("/v1/messages")).toBe(true);
    expect(isHotInferencePath("/v1/responses")).toBe(true);
    expect(isHotInferencePath("/v1/host/lease")).toBe(true);
    expect(isHotInferencePath("/v1/host/heartbeat")).toBe(true);
    expect(isHotInferencePath("/poe/bots/x")).toBe(true);
    expect(classifyAuditRequest("POST", "/v1/chat/completions")).toBeNull();
    expect(classifyAuditRequest("POST", "/v1/host/register")).toBeNull();
  });

  it("classifies auth, key, host, pool, org, cashout, and policy mutations", () => {
    expect(classifyAuditRequest("POST", "/v1/auth/login")).toMatchObject({ action: "auth.login" });
    expect(classifyAuditRequest("POST", "/v1/api-keys")).toMatchObject({ action: "key.create" });
    expect(classifyAuditRequest("DELETE", "/v1/api-keys/key_1")).toMatchObject({
      action: "key.revoke",
      target_id: "key_1",
    });
    expect(classifyAuditRequest("POST", "/v1/hosts/h1/revoke")).toMatchObject({
      action: "host.revoke",
      target_id: "h1",
    });
    expect(classifyAuditRequest("POST", "/v1/pools")).toMatchObject({ action: "pool.create" });
    expect(classifyAuditRequest("POST", "/v1/pools/import")).toMatchObject({ action: "pool.import", target_type: "pool" });
    expect(classifyAuditRequest("GET", "/v1/pools/p1/export")).toBeNull();
    expect(classifyAuditRequest("POST", "/pools")).toBeNull();
    expect(classifyAuditRequest("POST", "/pools/p1/split-mode")).toBeNull();
    expect(classifyAuditRequest("POST", "/v1/orgs")).toMatchObject({ action: "org.create" });
    expect(classifyAuditRequest("POST", "/cashout")).toMatchObject({ action: "billing.cashout" });
    expect(classifyAuditRequest("POST", "/auto-payout")).toMatchObject({ action: "billing.auto_payout" });
    expect(classifyAuditRequest("POST", "/usdc-payout")).toMatchObject({ action: "billing.usdc_payout" });
    expect(classifyAuditRequest("POST", "/v1/pools/p1/split-mode")).toMatchObject({
      action: "pool.split_mode",
      target_id: "p1",
    });
    expect(classifyAuditRequest("POST", "/v1/account/delete")).toMatchObject({
      action: "account.delete",
      target_type: "account",
    });
    expect(classifyAuditRequest("GET", "/v1/account/export")).toBeNull();
    expect(classifyAuditRequest("POST", "/sso/acme/saml/acs")).toMatchObject({
      action: "auth.sso",
      target_type: "account",
    });
    expect(classifyAuditRequest("GET", "/sso/callback")).toMatchObject({ action: "auth.sso" });
    expect(classifyAuditRequest("GET", "/sso/acme/start")).toBeNull();
    expect(classifyAuditRequest("GET", "/sso/discover")).toBeNull();
    expect(classifyAuditRequest("POST", "/v1/auth/sso")).toBeNull();
    expect(classifyAuditRequest("POST", "/v1/federation/peers")).toMatchObject({
      action: "federation.peer.add",
      target_type: "federation_peer",
    });
    expect(classifyAuditRequest("GET", "/v1/federation/peers")).toBeNull();
    expect(classifyAuditRequest("GET", "/ops/federation")).toBeNull();
    expect(classifyAuditRequest("POST", "/v1/releases/manifest")).toMatchObject({
      action: "release.manifest",
      target_type: "release",
    });
    expect(classifyAuditRequest("GET", "/v1/releases/manifest")).toBeNull();
    expect(classifyAuditRequest("GET", "/v1/blessed-builds")).toBeNull();
    expect(classifyAuditRequest("PUT", "/v1/orgs/org_1/policy")).toMatchObject({
      action: "org.policy.update",
      target_id: "org_1",
    });
    expect(classifyAuditRequest("PUT", "/v1/orgs/org_1/models/acme-secure-8b")).toMatchObject({
      action: "org.model.update",
      target_type: "model",
      target_id: "acme-secure-8b",
    });
    expect(classifyAuditRequest("DELETE", "/v1/orgs/org_1/models/acme-secure-8b")).toMatchObject({
      action: "org.model.delete",
      target_type: "model",
      target_id: "acme-secure-8b",
    });
    expect(classifyAuditRequest("GET", "/v1/orgs/org_1/models")).toBeNull();
    expect(classifyAuditRequest("PUT", "/v1/orgs/org_1/sso")).toMatchObject({
      action: "org.sso.update",
      target_id: "org_1",
    });
    expect(classifyAuditRequest("POST", "/v1/orgs/org_1/scim/token")).toMatchObject({
      action: "org.scim.token",
      target_id: "org_1",
    });
    expect(classifyAuditRequest("POST", "/scim/v2/Users")).toMatchObject({
      action: "org.scim.user.create",
      target_type: "scim_user",
    });
    expect(classifyAuditRequest("PUT", "/scim/v2/Users/usr_1")).toMatchObject({
      action: "org.scim.user.replace",
      target_id: "usr_1",
    });
    expect(classifyAuditRequest("PATCH", "/scim/v2/Users/usr_1")).toMatchObject({
      action: "org.scim.user.patch",
      target_id: "usr_1",
    });
    expect(classifyAuditRequest("DELETE", "/scim/v2/Users/usr_1")).toMatchObject({
      action: "org.scim.user.delete",
      target_id: "usr_1",
    });
    expect(classifyAuditRequest("POST", "/scim/v2/Groups")).toMatchObject({
      action: "org.scim.group.create",
      target_type: "scim_group",
    });
    expect(classifyAuditRequest("PUT", "/scim/v2/Groups/grp_1")).toMatchObject({
      action: "org.scim.group.replace",
      target_id: "grp_1",
    });
    expect(classifyAuditRequest("PATCH", "/scim/v2/Groups/grp_1")).toMatchObject({
      action: "org.scim.group.patch",
      target_id: "grp_1",
    });
    expect(classifyAuditRequest("DELETE", "/scim/v2/Groups/grp_1")).toMatchObject({
      action: "org.scim.group.delete",
      target_id: "grp_1",
    });
    expect(classifyAuditRequest("GET", "/scim/v2/Users")).toBeNull();
    expect(classifyAuditRequest("GET", "/scim/v2/Users/usr_1")).toBeNull();
    expect(classifyAuditRequest("GET", "/scim/v2/Groups")).toBeNull();
    expect(classifyAuditRequest("PUT", "/v1/orgs/org_1/keys/key_1/scopes")).toMatchObject({
      action: "org.key.scopes",
      target_id: "key_1",
    });
    expect(classifyAuditRequest("POST", "/org/edr")).toMatchObject({ action: "org.edr.update" });
    expect(classifyAuditRequest("POST", "/org/sso")).toBeNull();
    expect(classifyAuditRequest("POST", "/org/scim")).toBeNull();
    expect(classifyAuditRequest("POST", "/org/edr/verify")).toBeNull();
    expect(classifyAuditRequest("POST", "/device/approve")).toMatchObject({ action: "device.approve" });
    expect(classifyAuditRequest("POST", "/v1/device/token")).toMatchObject({
      action: "device.token",
      target_type: "host_token",
    });
    expect(classifyAuditRequest("POST", "/v1/device/code")).toBeNull();
    expect(classifyAuditRequest("POST", "/discord/interactions")).toBeNull();
    expect(classifyAuditRequest("POST", "/notify/unsubscribe")).toMatchObject({
      action: "notify.unsubscribe",
      target_type: "account",
    });
    expect(classifyAuditRequest("GET", "/notify/unsubscribe")).toBeNull();
    expect(classifyAuditRequest("POST", "/v1/referral/register")).toMatchObject({ action: "referral.register" });
    expect(classifyAuditRequest("POST", "/v1/referral/apply")).toMatchObject({ action: "referral.apply" });
    expect(classifyAuditRequest("GET", "/v1/orgs/org_1/audit")).toBeNull();
  });

  it("reads org id from HTML Location query", () => {
    expect(orgIdFromLocation("/org/edr?org=org_1&flash=edr_saved")).toBe("org_1");
    expect(orgIdFromLocation("https://neuronpool.example.test/org/edr?org=org_1")).toBe("org_1");
    expect(orgIdFromLocation("/dashboard/earnings?flash=cashout_submitted")).toBeNull();
    expect(orgIdFromLocation(null)).toBeNull();
  });

  it("records 2xx mutations and 401 auth, not other errors", () => {
    expect(shouldAuditStatus("key.create", 200)).toBe(true);
    expect(shouldAuditStatus("org.create", 201)).toBe(true);
    expect(shouldAuditStatus("auth.login", 401)).toBe(true);
    expect(shouldAuditStatus("key.create", 401)).toBe(false);
    expect(shouldAuditStatus("auth.login", 500)).toBe(false);
    expect(shouldAuditStatus("billing.cashout", 302, "/dashboard/earnings?flash=cashout_submitted")).toBe(true);
    expect(shouldAuditStatus("billing.auto_payout", 302, "/dashboard/earnings?flash=auto_payout_on")).toBe(true);
    expect(shouldAuditStatus("billing.connect", 302, "https://connect.stripe.com/setup/s/acct_x")).toBe(true);
    expect(shouldAuditStatus("auth.signup", 302, "/dashboard")).toBe(true);
    expect(shouldAuditStatus("auth.signup", 302, "/dashboard/pools")).toBe(true);
    expect(shouldAuditStatus("billing.auto_payout", 302, "/login")).toBe(false);
    expect(shouldAuditStatus("pool.create", 302, "/login?next=%2Fdashboard%2Fpools")).toBe(false);
    expect(shouldAuditStatus("pool.join", 302, "https://neuronpool.example.test/login?next=%2Fjoin%2Fabc")).toBe(false);
    expect(shouldAuditStatus("auth.login", 302, "/sso/acme/start")).toBe(false);
    expect(shouldAuditStatus("auth.login", 302, "https://neuronpool.example.test/sso/acme/start")).toBe(false);
    expect(shouldAuditStatus("auth.login", 302, "/sso/acme/start?next=%2Fdevice")).toBe(false);
    expect(shouldAuditStatus("auth.login", 302, "/dashboard")).toBe(true);
    expect(shouldAuditStatus("key.create", 302)).toBe(true);
  });
});

describe("audit sanitize + hash chain", () => {
  it("strips prompt/response/secret meta and never keeps message arrays", () => {
    const clean = sanitizeMeta({
      status: 200,
      prompt: "secret prompt text",
      response: "model output",
      messages: [{ role: "user", content: "hi" }],
      password: "hunter2",
      token: "sk-live",
      access_token: "ht-neuronpool-secret",
      model: "gpt-oss-20b",
      nested: { content: "nope", ok: true },
    });
    expect(clean).toEqual({ status: 200, model: "gpt-oss-20b", nested: { ok: true } });
    expect(JSON.stringify(clean)).not.toMatch(/prompt|response|hunter2|sk-live|ht-neuronpool-secret|secret prompt/i);
  });

  it("bumps timestamps so list order matches append order", () => {
    expect(nextAuditTs(undefined, 1_000)).toBe(1_000);
    expect(nextAuditTs(null, 1_000)).toBe(1_000);
    expect(nextAuditTs(1_000, 1_000)).toBe(1_001);
    expect(nextAuditTs(1_000, 999)).toBe(1_001);
    expect(nextAuditTs(1_000, 1_500)).toBe(1_500);
  });

  it("hashes canonically and verifies a chain end-to-end", async () => {
    const a = {
      id: "e1",
      org_id: "org_1",
      actor_type: "account",
      actor_id: "acct_1",
      action: "org.create",
      target_type: "org",
      target_id: "org_1",
      ip: "1.1.1.1",
      ua: "test",
      meta_json: "{}",
      ts: 1_000,
    };
    const h1 = await hashAuditRow(a, "");
    const b = { ...a, id: "e2", action: "org.update", ts: 2_000 };
    const h2 = await hashAuditRow(b, h1);
    expect(h1).toHaveLength(64);
    expect(h2).not.toBe(h1);
    expect(canonicalAuditRow(a)).toContain("org.create");

    const ok = await verifyAuditChain([
      { ...a, prev_hash: "", hash: h1 },
      { ...b, prev_hash: h1, hash: h2 },
    ]);
    expect(ok).toEqual({ ok: true });

    const broken = await verifyAuditChain([
      { ...a, prev_hash: "", hash: h1 },
      { ...b, prev_hash: "deadbeef", hash: h2 },
    ]);
    expect(broken).toEqual({ ok: false, broken_at: "e2" });
  });

  it("recordAudit drops forbidden meta before persist", async () => {
    const store = new MemoryNeuronpoolStore();
    const row = await recordAudit(store, {
      actor_id: "acct_1",
      action: "key.create",
      target_type: "api_key",
      target_id: "key_1",
      meta: { prompt: "do not store", status: 200 },
      ts: 1_000,
    });
    expect(row.meta_json).toBe(JSON.stringify({ status: 200 }));
    expect(row.meta_json).not.toMatch(/do not store/);
    expect(row.prev_hash).toBe("");
    expect(row.hash).toHaveLength(64);
  });
});

describe("audit GET /v1/orgs/:id/audit", () => {
  it("lets auditor+ read org events; members and strangers cannot", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "auditor@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");

    const created = await app.request(
      "/v1/orgs",
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Acme" }) },
      env,
    );
    expect(created.status).toBe(201);
    const { org } = await json<{ org: { id: string } }>(created);

    await store.addOrgMember({ org_id: org.id, account_id: auditor.account.id, role: "auditor", created_at: 1 });
    await store.addOrgMember({ org_id: org.id, account_id: member.account.id, role: "member", created_at: 1 });

    const asOwner = await app.request(`/v1/orgs/${org.id}/audit`, { headers: cookieHeaders(ownerCookie) }, env);
    expect(asOwner.status).toBe(200);
    const ownerBody = await json<{ events: Array<{ action: string; org_id: string }>; next: string | null }>(asOwner);
    expect(ownerBody.events.some((e) => e.action === "org.create")).toBe(true);
    expect(ownerBody.events.every((e) => e.org_id === org.id)).toBe(true);
    expect(JSON.stringify(ownerBody)).not.toMatch(/password|prompt|sk-neuronpool/i);

    const asAuditor = await app.request(`/v1/orgs/${org.id}/audit`, { headers: cookieHeaders(auditorCookie) }, env);
    expect(asAuditor.status).toBe(200);

    const asMember = await app.request(`/v1/orgs/${org.id}/audit`, { headers: cookieHeaders(memberCookie) }, env);
    expect(asMember.status).toBe(403);

    const asStranger = await app.request(`/v1/orgs/${org.id}/audit`, { headers: cookieHeaders(strangerCookie) }, env);
    expect(asStranger.status).toBe(404);

    const anon = await app.request(`/v1/orgs/${org.id}/audit`, {}, env);
    expect(anon.status).toBe(401);
  });

  it("paginates with after=, filters action, and exports jsonl/csv", async () => {
    const { app, env } = makeApp({ now: () => 1_700_000_000_000 });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Paged" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}`,
      { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Paged Inc" }) },
      env,
    );

    const page1 = await json<{ events: Array<{ id: string; action: string }>; next: string | null }>(
      await app.request(`/v1/orgs/${org.id}/audit?limit=1`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(page1.events).toHaveLength(1);
    expect(page1.next).toBe(page1.events[0]!.id);

    const page2 = await json<{ events: Array<{ id: string }>; next: string | null }>(
      await app.request(`/v1/orgs/${org.id}/audit?limit=10&after=${page1.next}`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(page2.events.every((e) => e.id !== page1.events[0]!.id)).toBe(true);

    const filtered = await json<{ events: Array<{ action: string }> }>(
      await app.request(`/v1/orgs/${org.id}/audit?action=org.update`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(filtered.events.length).toBeGreaterThan(0);
    expect(filtered.events.every((e) => e.action === "org.update")).toBe(true);

    const csv = await app.request(`/v1/orgs/${org.id}/audit?format=csv`, { headers: cookieHeaders(cookie) }, env);
    expect(csv.headers.get("content-type")).toMatch(/csv/);
    const csvText = await csv.text();
    expect(csvText.startsWith("id,ts,org_id")).toBe(true);
    expect(csvText).toMatch(/org\.create/);
    expect(csvText).not.toMatch(/password|prompt/i);

    const jsonl = await app.request(`/v1/orgs/${org.id}/audit?format=jsonl`, { headers: cookieHeaders(cookie) }, env);
    const lines = (await jsonl.text()).split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!).action).toBeTruthy();

    const verified = await json<{ ok: boolean; events: number }>(
      await app.request(`/v1/orgs/${org.id}/audit/verify`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(verified).toMatchObject({ ok: true });
    expect(verified.events).toBeGreaterThan(0);
  });

  it("does not record chat completions on the hot path", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "buyer@example.com");
    const before = (await store.listAuditLog({})).length;
    await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "secret prompt" }] }),
      },
      env,
    );
    const after = await store.listAuditLog({});
    expect(after).toHaveLength(before);
    expect(JSON.stringify(after)).not.toMatch(/secret prompt/);
  });
});

describe("SIEM formatters + batch push", () => {
  it("formats generic webhook and Splunk/LogScale HEC envelopes without prompt content", () => {
    const event = {
      id: "e1",
      org_id: "org_1",
      actor_type: "account",
      actor_id: "acct_1",
      action: "org.create",
      target_type: "org",
      target_id: "org_1",
      ip: null,
      ua: null,
      meta_json: JSON.stringify({ status: 201 }),
      ts: 1_700_000_000_000,
      prev_hash: "",
      hash: "abc",
    };
    const webhook = formatSiemWebhook([event]);
    expect(webhook.events[0]).toMatchObject({ id: "e1", action: "org.create" });
    expect(JSON.stringify(webhook)).not.toMatch(/prompt|password/i);

    const hec = formatSiemHec([event], "neuronpool");
    expect(hec[0]).toMatchObject({
      time: 1_700_000_000,
      host: "neuronpool",
      source: "neuronpool-audit",
      sourcetype: "_json",
    });
    expect(hec[0]!.event.action).toBe("org.create");
    expect(siemHecBody([event])).toContain("neuronpool-audit");
    expect(formatAuditCsv([event])).toContain("org.create");
    expect(formatAuditJsonl([event])).toContain('"action":"org.create"');
    expect(JSON.stringify(auditEventPublic(event))).not.toMatch(/prompt/);
  });

  it("picks Splunk vs LogScale Authorization schemes from the URL", () => {
    expect(siemAuthHeader("https://http-inputs.splunkcloud.com/services/collector", "tok")).toBe("Splunk tok");
    expect(siemAuthHeader("https://cloud.community.humio.com/api/v1/ingest/hec", "tok")).toBe("Bearer tok");
    expect(siemAuthHeader("https://api.logscale.com/api/v1/ingest/hec", "tok")).toBe("Bearer tok");
  });

  it("pushes each event once after a simulated outage (at-least-once cursor)", async () => {
    const store = new MemoryNeuronpoolStore();
    await recordAudit(store, {
      org_id: null,
      actor_id: "acct_1",
      action: "auth.login",
      target_type: "account",
      ts: 1_000,
      id: "e1",
    });
    await recordAudit(store, {
      org_id: null,
      actor_id: "acct_1",
      action: "key.create",
      target_type: "api_key",
      ts: 2_000,
      id: "e2",
    });

    const received: string[] = [];
    let failOnce = true;
    const fakeFetch: typeof fetch = async (_url, init) => {
      if (failOnce) {
        failOnce = false;
        return new Response("nope", { status: 503 });
      }
      received.push(String(init?.body ?? ""));
      return new Response("ok", { status: 200 });
    };

    const env = {
      SIEM_WEBHOOK_URL: "https://siem.example.test/hec",
      SIEM_HEC_TOKEN: "hec-token",
      APP_NAME: "NeuronPool",
    };
    const first = await pushSiemBatch({ store, env, now: 130_000, fetch: fakeFetch });
    expect(first.error).toBe("http_503");
    expect(first.sent).toBe(0);
    expect((await store.getAuditSiemState())?.last_exported_id).toBeNull();

    const backoff = await pushSiemBatch({ store, env, now: 130_001, fetch: fakeFetch });
    expect(backoff.skipped).toBe("backoff");

    const retry = await pushSiemBatch({ store, env, now: 130_000 + 60_000, fetch: fakeFetch });
    expect(retry.sent).toBe(2);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatch(/"e1"/);
    expect(received[0]).toMatch(/"e2"/);
    expect(received[0]).not.toMatch(/hec-token|prompt/i);
    expect((await store.getAuditSiemState())?.last_exported_id).toBe("e2");

    const idle = await pushSiemBatch({ store, env, now: 140_000 + 60_000, fetch: fakeFetch });
    expect(idle.sent).toBe(0);
    expect(received).toHaveLength(1);

    await recordAudit(store, {
      org_id: null,
      actor_id: "acct_1",
      action: "org.create",
      target_type: "org",
      ts: 3_000,
      id: "e3",
    });
    const next = await pushSiemBatch({ store, env, now: 150_000 + 60_000, fetch: fakeFetch });
    expect(next.sent).toBe(1);
    expect(received[1]).toMatch(/"e3"/);
    expect(received[1]).not.toMatch(/"e1"/);
  });

  it("is a no-op without SIEM_WEBHOOK_URL and when air-gapped", async () => {
    const store = new MemoryNeuronpoolStore();
    await recordAudit(store, {
      actor_id: "a",
      action: "auth.login",
      target_type: "account",
      ts: 1,
    });
    expect(await pushSiemBatch({ store, env: {}, now: 1 })).toMatchObject({ skipped: "unconfigured", sent: 0 });
    expect(
      await pushSiemBatch({
        store,
        env: { SIEM_WEBHOOK_URL: "https://api.stripe.com/v1/audit", AIR_GAPPED: "1" },
        now: 1,
      }),
    ).toMatchObject({ skipped: "air_gapped", sent: 0 });
  });
});

describe("auditAfterRequest hook", () => {
  it("records from context without reading a request body", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("hook@example.com", "hash", 1_000);
    const session = await store.createSession(account.id, 1_000, 60_000);
    const res = new Response(JSON.stringify({ org: { id: "org_hook" }, ok: true }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
    const event = await auditAfterRequest(
      {
        req: {
          method: "POST",
          url: "https://example.test/v1/orgs",
          header: (n) => (n === "Cookie" ? `neuronpool_session=${session.id}` : undefined),
        },
        res,
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "org.create",
      actor_id: account.id,
      org_id: "org_hook",
      target_id: "org_hook",
    });
    expect(event?.meta_json).toBe(JSON.stringify({ status: 201 }));
  });

  it("records inbound SCIM from the token prefix, not the secret", async () => {
    const store = new MemoryNeuronpoolStore();
    const token = "np_scim_" + "ab".repeat(12);
    const prefix = token.slice(0, 16);
    const { sha256Hex } = await import("../crypto");
    await store.upsertScimToken({
      org_id: "org_scim_aud",
      token_hash: await sha256Hex(token),
      prefix,
      created_at: 1,
    });
    const event = await auditAfterRequest(
      {
        req: {
          method: "DELETE",
          url: "https://example.test/scim/v2/Users/usr_1",
          header: (n) => (n === "Authorization" ? `Bearer ${token}` : undefined),
        },
        res: new Response(null, { status: 204 }),
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "org.scim.user.delete",
      actor_type: "scim",
      actor_id: prefix,
      org_id: "org_scim_aud",
      target_type: "scim_user",
      target_id: "usr_1",
    });
    expect(JSON.stringify(event)).not.toContain(token);
  });

  it("records federation peer add as ops, never the bearer secret", async () => {
    const store = new MemoryNeuronpoolStore();
    const event = await auditAfterRequest(
      {
        req: {
          method: "POST",
          url: "https://example.test/v1/federation/peers",
          header: (n) => (n === "Authorization" ? "Bearer ops-secret" : undefined),
        },
        res: new Response(JSON.stringify({ peer: { id: "peer_1", url: "https://peer.test" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
        env: { OPS_KEY: "ops-secret" } as import("../types").Bindings,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "federation.peer.add",
      actor_type: "ops",
      actor_id: "ops",
      target_type: "federation_peer",
      target_id: "peer_1",
      org_id: null,
    });
    expect(JSON.stringify(event)).not.toContain("ops-secret");
  });

  it("records signed release ingest as release_key, not the signature", async () => {
    const store = new MemoryNeuronpoolStore();
    const signature = "dGVzdC1zaWduYXR1cmU";
    const event = await auditAfterRequest(
      {
        req: {
          method: "POST",
          url: "https://example.test/v1/releases/manifest",
          header: () => undefined,
        },
        res: new Response(JSON.stringify({ ok: true, version: "0.2.0", blessed: 2, revoked: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "release.manifest",
      actor_type: "release",
      actor_id: "release_key",
      target_type: "release",
      target_id: "0.2.0",
      org_id: null,
    });
    expect(JSON.stringify(event)).not.toContain(signature);
  });

  it("records SAML ACS from the new session and org slug, not the assertion", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("saml@acme.test", "hash", 1_000);
    const session = await store.createSession(account.id, 1_000, 60_000);
    await store.createOrg({
      id: "org_sso_aud",
      slug: "acme",
      name: "Acme",
      plan: "team",
      region: null,
      created_at: 1,
    });
    const { sessionCookieHeader } = await import("../crypto");
    const { SESSION_COOKIE } = await import("@neuronpool/shared");
    const event = await auditAfterRequest(
      {
        req: {
          method: "POST",
          url: "https://example.test/sso/acme/saml/acs",
          header: () => undefined,
        },
        res: new Response(null, {
          status: 302,
          headers: {
            location: "/dashboard",
            "set-cookie": sessionCookieHeader(SESSION_COOKIE, session.id, 60, false),
          },
        }),
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "auth.sso",
      actor_type: "account",
      actor_id: account.id,
      org_id: "org_sso_aud",
      target_type: "account",
      target_id: account.id,
    });
  });

  it("records device-token mint from the host-token row, not the plaintext", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("device-aud@example.com", "hash", 1_000);
    const plaintext = "ht-neuronpool-deviceaudittoken";
    const { sha256Hex } = await import("../crypto");
    const row = await store.createHostToken({
      id: "tok_device_aud",
      account_id: account.id,
      prefix: plaintext.slice(0, 16),
      token_hash: await sha256Hex(plaintext),
      created_at: 1_000,
    });
    const event = await auditAfterRequest(
      {
        req: {
          method: "POST",
          url: "https://example.test/v1/device/token",
          header: () => undefined,
        },
        res: new Response(
          JSON.stringify({ access_token: plaintext, token_type: "Bearer", token: plaintext }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "device.token",
      actor_type: "account",
      actor_id: account.id,
      target_type: "host_token",
      target_id: row.id,
      org_id: null,
    });
    expect(event?.meta_json).toBe(JSON.stringify({ status: 200 }));
    expect(JSON.stringify(event)).not.toContain(plaintext);
  });

  it("records HMAC unsubscribe from the account id, not the token MAC", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("unsub-aud@example.com", "hash", 1_000);
    const env = { NOTIFY_UNSUBSCRIBE_SECRET: "unsub-secret" } as import("../types").Bindings;
    const { signUnsubscribeToken } = await import("../notifications/notify");
    const token = (await signUnsubscribeToken(account.id, env))!;
    const mac = token.slice(token.lastIndexOf(".") + 1);
    const event = await auditAfterRequest(
      {
        req: {
          method: "POST",
          url: `https://example.test/notify/unsubscribe?token=${encodeURIComponent(token)}`,
          header: () => undefined,
        },
        res: new Response("<html>unsubscribed</html>", { status: 200, headers: { "content-type": "text/html" } }),
        get: ((name: string) => (name === "store" ? store : undefined)) as never,
        env,
      },
      { now: () => 5_000 },
    );
    expect(event).toMatchObject({
      action: "notify.unsubscribe",
      actor_type: "account",
      actor_id: account.id,
      target_type: "account",
      target_id: account.id,
      org_id: null,
    });
    expect(event?.meta_json).toBe(JSON.stringify({ status: 200 }));
    expect(JSON.stringify(event)).not.toContain(mac);
    expect(JSON.stringify(event)).not.toContain(token);
  });
});
