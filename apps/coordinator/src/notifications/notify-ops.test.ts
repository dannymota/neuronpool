import { describe, expect, it } from "vitest";
import { json, makeApp } from "../test-helpers";
import type { Bindings } from "../types";

const OPS = "ops-secret";

function post(body: unknown, key?: string): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  };
}

function sender(opts: { fail?: string } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const email = {
    send: async (message: unknown) => {
      if (opts.fail) throw new Error(opts.fail);
      sent.push(message as Record<string, unknown>);
      return { messageId: "msg_1" };
    },
  } as unknown as NonNullable<Bindings["EMAIL"]>;
  return { email, sent };
}

describe("POST /ops/notify/test (e-mail delivery check)", () => {
  it("fails closed without OPS_KEY and rejects a wrong key", async () => {
    const { app, env } = makeApp();
    const unconfigured = await app.request("/ops/notify/test", post({ to: "ops@example.com" }, OPS), env);
    expect(unconfigured.status).toBe(503);
    expect(await json(unconfigured)).toEqual({ error: "ops_unconfigured" });
    env.OPS_KEY = OPS;
    const wrong = await app.request("/ops/notify/test", post({ to: "ops@example.com" }, "nope"), env);
    expect(wrong.status).toBe(401);
  });

  it("validates the address and reports an unconfigured transport", async () => {
    const { app, env } = makeApp();
    env.OPS_KEY = OPS;
    const bad = await app.request("/ops/notify/test", post({ to: "not-an-address" }, OPS), env);
    expect(bad.status).toBe(400);
    expect(await json(bad)).toEqual({ error: "invalid_to" });
    const missing = await app.request("/ops/notify/test", post({}, OPS), env);
    expect(missing.status).toBe(400);
    const none = await app.request("/ops/notify/test", post({ to: "ops@example.com" }, OPS), env);
    expect(none.status).toBe(503);
    expect(await json(none)).toEqual({ error: "email_unconfigured" });
  });

  it("sends one fixed message through the EMAIL binding and never includes user data", async () => {
    const { app, env } = makeApp();
    const { email, sent } = sender();
    env.OPS_KEY = OPS;
    env.EMAIL = email;
    env.NOTIFY_FROM = "NeuronPool <notify@example.test>";
    const res = await app.request("/ops/notify/test", post({ to: "ops@example.com" }, OPS), env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ sent: true, transport: "cloudflare" });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("ops@example.com");
    expect(sent[0]?.from).toEqual({ name: "NeuronPool", email: "notify@example.test" });
    expect(String(sent[0]?.subject)).toBe("NeuronPool test e-mail");
    expect(String(sent[0]?.text)).toContain("https://neuronpool.example.test");
    expect(String(sent[0]?.text)).toContain("Transport: cloudflare");
    expect(JSON.stringify(sent)).not.toContain("prompt");
  });

  it("surfaces a provider rejection as 502 send_failed and an air-gapped coordinator as 503", async () => {
    const { app, env } = makeApp();
    env.OPS_KEY = OPS;
    env.NOTIFY_FROM = "ops@example.com";
    env.EMAIL = sender({ fail: "destination address not verified" }).email;
    const rejected = await app.request("/ops/notify/test", post({ to: "ops@example.com" }, OPS), env);
    expect(rejected.status).toBe(502);
    expect(await json(rejected)).toEqual({
      sent: false,
      transport: "cloudflare",
      error: "send_failed",
      detail: "destination address not verified",
    });
    env.AIR_GAPPED = "1";
    const gapped = await app.request("/ops/notify/test", post({ to: "ops@example.com" }, OPS), env);
    expect(gapped.status).toBe(503);
    expect(await json(gapped)).toEqual({ sent: false, transport: "cloudflare", error: "air_gapped" });
  });
});
