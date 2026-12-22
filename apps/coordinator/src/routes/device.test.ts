
import { HOST_TOKEN_PREFIX } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import {
  DEVICE_CODE_EXPIRES_SEC,
  DEVICE_CODE_INTERVAL_SEC,
  USER_CODE_ALPHABET,
  USER_CODE_LENGTH,
  generateUserCode,
  userCodeHasAmbiguousGlyphs,
} from "../accounts/device";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { fakeRateLimit } from "../rate-limit";
import { json, makeApp, signup, testEnv } from "../test-helpers";

const USER_CODE_RE = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`);

type Issued = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

describe("device-code helpers", () => {
  it("issues 8-character user codes without ambiguous glyphs", () => {
    for (let i = 0; i < 32; i++) {
      const code = generateUserCode();
      expect(code).toMatch(USER_CODE_RE);
      expect(userCodeHasAmbiguousGlyphs(code)).toBe(false);
    }
  });
});

describe("POST /v1/device/code and /v1/device/token", () => {
  it("issues RFC 8628 device+user codes and polls pending → approved → used", async () => {
    let now = 1_000_000;
    const { app, store, env } = makeApp({ now: () => now });
    const { cookie, body: signupBody } = await signup(app, env, "device@example.com");

    const issuedRes = await app.request("/v1/device/code", { method: "POST" }, env);
    expect(issuedRes.status).toBe(200);
    const issued = await json<Issued>(issuedRes);
    expect(issued.device_code.length).toBeGreaterThan(16);
    expect(issued.user_code).toMatch(USER_CODE_RE);
    expect(issued.expires_in).toBe(DEVICE_CODE_EXPIRES_SEC);
    expect(issued.interval).toBe(DEVICE_CODE_INTERVAL_SEC);
    expect(issued.verification_uri).toBe(`${env.APP_URL}/device`);
    expect(issued.verification_uri_complete).toBe(`${env.APP_URL}/device?user_code=${issued.user_code}`);

    const pending = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: issued.device_code,
        }),
      },
      env,
    );
    expect(pending.status).toBe(400);
    expect(await json(pending)).toMatchObject({ error: "authorization_pending" });
    expect(await store.listAuditLog({ action: "device.token" })).toEqual([]);

    now += 1_000;
    const slow = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: issued.device_code }),
      },
      env,
    );
    expect(slow.status).toBe(400);
    expect(await json(slow)).toMatchObject({ error: "slow_down" });

    now += DEVICE_CODE_INTERVAL_SEC * 1000;
    const approved = await store.approveDeviceCode(issued.user_code, signupBody.account.id, now);
    expect(approved?.status).toBe("approved");

    const tokenRes = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: issued.device_code }),
      },
      env,
    );
    expect(tokenRes.status).toBe(200);
    const minted = await json<{ access_token: string; token_type: string; token: string }>(tokenRes);
    expect(minted.token_type).toBe("Bearer");
    expect(minted.access_token.startsWith(HOST_TOKEN_PREFIX)).toBe(true);
    expect(minted.token).toBe(minted.access_token);
    const mintedAudit = await store.listAuditLog({ action: "device.token" });
    expect(mintedAudit).toHaveLength(1);
    const hostTok = (await store.listHostTokens(signupBody.account.id)).find((t) =>
      minted.access_token.startsWith(t.prefix),
    );
    expect(mintedAudit[0]).toMatchObject({
      actor_type: "account",
      actor_id: signupBody.account.id,
      target_type: "host_token",
      target_id: hostTok?.id,
    });
    expect(JSON.stringify(mintedAudit[0])).not.toContain(minted.access_token);

    now += 61_000;
    const used = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: issued.device_code }),
      },
      env,
    );
    expect(used.status).toBe(400);
    expect(await json(used)).toMatchObject({ error: "invalid_grant" });

    const hosts = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${minted.access_token}` } }, env);
    expect(hosts.status).toBe(200);

    const dash = await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(dash.status).toBe(200);
  });

  it("returns expired_token after expires_in", async () => {
    let now = 5_000;
    const { app, env, store } = makeApp({ now: () => now });
    const issued = await json<Issued>(await app.request("/v1/device/code", { method: "POST" }, env));
    now += DEVICE_CODE_EXPIRES_SEC * 1000;
    const res = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: issued.device_code }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "expired_token" });
    expect(await store.listAuditLog({ action: "device.token" })).toEqual([]);
  });

  it("rejects an unknown device_code with invalid_grant", async () => {
    const { app, env, store } = makeApp();
    const res = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: "nope" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_grant" });
    expect(await store.listAuditLog({ action: "device.token" })).toEqual([]);
  });

  it("rate-limits POST /v1/device/code per IP via the limiter", async () => {
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub(), rateLimits: { RL_DEVICE: fakeRateLimit(0) } });
    const env = testEnv();
    const res = await app.request(
      "/v1/device/code",
      { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.9" } },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: "rate_limited" });
    expect(Number(res.headers.get("Retry-After"))).toSatisfy((wait: number) => wait >= 1 && wait <= 60);
  });
});

describe("GET /device + POST /device/approve", () => {
  it("bounces anonymous visitors to login and renders + approves a pending code", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "approve@example.com");
    const issued = await json<Issued>(await app.request("/v1/device/code", { method: "POST" }, env));

    const anon = await app.request(`/device?user_code=${issued.user_code}`, { redirect: "manual" }, env);
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toContain("/login?next=");

    const page = await app.request(`/device?user_code=${issued.user_code}`, {
      headers: { Cookie: `neuronpool_session=${cookie}` },
    }, env);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(issued.user_code.slice(0, 4));
    expect(html).toContain(`action="/device/approve"`);
    expect(html).not.toContain("expires in 5 minutes");
    expect(html).not.toContain("expires_at");

    const approve = await app.request("/device/approve", {
      method: "POST",
      headers: {
        Cookie: `neuronpool_session=${cookie}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: `user_code=${issued.user_code}`,
    }, env);
    expect(approve.status).toBe(302);
    const landing = approve.headers.get("location") ?? "";
    expect(landing).toBe(`/device?user_code=${issued.user_code.replace("-", "")}`);
    const approved = await store.listAuditLog({ action: "device.approve" });
    expect(approved).toHaveLength(1);

    const tokenRes = await app.request(
      "/v1/device/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: issued.device_code }),
      },
      env,
    );
    expect(tokenRes.status).toBe(200);
    const minted = await json<{ access_token: string }>(tokenRes);
    expect(minted.access_token.startsWith(HOST_TOKEN_PREFIX)).toBe(true);
    const tokenAudit = await store.listAuditLog({ action: "device.token" });
    expect(tokenAudit).toHaveLength(1);
    expect(tokenAudit[0]?.actor_id).toBe((await store.getAccountByEmail("approve@example.com"))?.id);
    expect(JSON.stringify(tokenAudit[0])).not.toContain(minted.access_token);
  });

  it("GET /device without a code shows the entry form", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "form@example.com");
    const page = await app.request("/device", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(page.status).toBe(200);
  });
});
