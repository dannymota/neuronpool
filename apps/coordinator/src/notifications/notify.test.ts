import { applyEvent } from "../hosts/reputation";
import { describe, expect, it } from "vitest";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import {
  CHALLENGE_FAIL_NOTIFY_STREAK,
  HOST_OFFLINE_LOOKBACK_MS,
  HOST_OFFLINE_SILENT_MS,
  RESEND_API_URL,
  consecutiveChallengeFailures,
  emailTransport,
  justQuarantined,
  notifyDedupeKey,
  notifyIfChallengeStreak,
  notifyIfQuarantined,
  notifyPayoutSent,
  parseMailbox,
  renderNotifyTemplate,
  runHostOfflineNotifyTick,
  sendEmail,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  type NotifyEnv,
  type NotifyKv,
} from "./notify";
import { challengeFailedTemplate } from "./templates/challenge_failed";
import { hostNotifyCopy } from "./templates/host-copy";
import { hostOfflineTemplate } from "./templates/host_offline";
import { payoutSentTemplate } from "./templates/payout_sent";
import { quarantineTemplate } from "./templates/quarantine";
import { makeApp, signup, testEnv } from "../test-helpers";
import type { Host, HostChallenge } from "../types";

const NOW = 1_700_000_000_000;
const UNSUB = "https://neuronpool.example.test/notify/unsubscribe?token=tok";

class FakeKV implements NotifyKv {
  store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
}

function recordingFetch() {
  const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), body: String(init?.body ?? ""), headers });
    return { ok: true, status: 200 } as Response;
  };
  return { fetch, calls };
}

function notifyEnv(overrides: Partial<NotifyEnv> = {}): NotifyEnv {
  return {
    APP_URL: "https://neuronpool.example.test",
    RESEND_API_KEY: "re_test",
    NOTIFY_FROM: "NeuronPool <notify@example.test>",
    NOTIFY_UNSUBSCRIBE_SECRET: "unsub-secret",
    AIR_GAPPED: "0",
    ...overrides,
  };
}

function hostRow(overrides: Partial<Host> & { id: string; account_id: string }): Host {
  return {
    os: "linux",
    hostname: `box-${overrides.id}`,
    runner: "llamacpp",
    models_json: JSON.stringify(["neuronpool-tiny-chat"]),
    trust_level: "software",
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Host;
}

describe("templates", () => {
  it("renders quarantine / challenge / offline / payout snapshots without prompt fields", () => {
    const q = quarantineTemplate({
      host_id: "host_1",
      hostname: "gpu1",
      model: "neuronpool-tiny-chat",
      at: NOW,
      unsubscribe_url: UNSUB,
    });
    expect(q.subject).toBe("NeuronPool: Computer Removed From Network");
    for (const part of [q.text, q.html]) for (const word of ["gpu1", "neuronpool-tiny-chat", "Its earnings on hold were canceled.", UNSUB]) expect(part).toContain(word);
    expect(q.text).not.toContain("host_1");
    expect(q.html).not.toContain("host_1");

    const c = challengeFailedTemplate({
      host_id: "host_1",
      hostname: "gpu1",
      at: NOW,
      unsubscribe_url: UNSUB,
    });
    expect(c.subject).toBe("NeuronPool: Computer Failed 3 Checks");
    expect(c.text).toContain("Computer: gpu1");
    expect(c.text).not.toContain("host_1");
    expect(c.text).not.toContain(new Date(NOW).toISOString());

    const o = hostOfflineTemplate({
      computers: [{ host_id: "host_1", hostname: "gpu1", last_heartbeat_at: NOW - HOST_OFFLINE_SILENT_MS - 1 }],
      unsubscribe_url: UNSUB,
    });
    expect(o.subject).toBe("NeuronPool: Computer Offline Over 1 Hour");
    expect(o.text).toContain("gpu1: last online ");
    expect(o.text).not.toContain("host_1");

    const p = payoutSentTemplate({ amount_microusd: 12_500_000, at: NOW, unsubscribe_url: UNSUB });
    expect(p.subject).toBe("NeuronPool: Payout Sent");
    expect(p.text).toContain("Your $12.50 payout is on its way.");

    for (const tpl of [q, c, o, p]) {
      const raw = JSON.stringify(tpl);
      expect(raw).not.toContain("prompt");
      expect(raw).not.toContain("messages");
      expect(raw).not.toContain("request_json");
    }

    expect(
      renderNotifyTemplate(
        "quarantine",
        { host_id: "host_1", hostname: "gpu1", model: "neuronpool-tiny-chat", at: NOW },
        UNSUB,
      )?.subject,
    ).toBe(q.subject);
  });

  it("falls back to host_id when hostname is missing, matching CLI hostname || id", () => {
    expect(hostNotifyCopy("gpu1", "host_1")).toBe("gpu1");
    expect(hostNotifyCopy("  studio-linux  ", "host_1")).toBe("studio-linux");
    expect(hostNotifyCopy("", "host_1")).toBe("host_1");
    expect(hostNotifyCopy(null, "host_1")).toBe("host_1");
    const fallback = quarantineTemplate({
      host_id: "host_1",
      at: NOW,
      unsubscribe_url: UNSUB,
    });
    expect(fallback.text).toContain("Computer: host_1");
  });
});

describe("unsubscribe token", () => {
  it("signs and verifies an HMAC token and rejects a tampered one", async () => {
    const env = notifyEnv();
    const token = (await signUnsubscribeToken("acct_1", env))!;
    expect(token.startsWith("acct_1.")).toBe(true);
    expect(await verifyUnsubscribeToken(token, env)).toEqual({ ok: true, accountId: "acct_1" });
    expect(await verifyUnsubscribeToken(`${token}x`, env)).toEqual({ ok: false });
    expect(await verifyUnsubscribeToken("not-a-token", env)).toEqual({ ok: false });
    const other = notifyEnv({ NOTIFY_UNSUBSCRIBE_SECRET: "other" });
    expect(await verifyUnsubscribeToken(token, other)).toEqual({ ok: false });
  });

  it("turns emails off on a click or a mail program's one-click request, never on opening the link", async () => {
    const { app, store } = makeApp();
    const env = testEnv({
      STRIPE_WEBHOOK_SECRET: "whsec_test",
      NOTIFY_UNSUBSCRIBE_SECRET: "unsub-secret",
      APP_URL: "https://neuronpool.example.test",
    });
    const { body } = await signup(app, env, "owner@example.com");
    expect((await store.getAccountById(body.account.id))?.notify_email).toBe(1);
    const token = (await signUnsubscribeToken(body.account.id, env))!;

    const opened = await app.request(`/notify/unsubscribe?token=${encodeURIComponent(token)}`, {}, env);
    expect(opened.status).toBe(200);
    expect(await opened.text()).toContain("Turn emails off");
    expect((await store.getAccountById(body.account.id))?.notify_email).toBe(1);
    expect(await store.listAuditLog({ action: "notify.unsubscribe" })).toHaveLength(0);

    const oneClick = { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" };
    const first = await app.request(`/notify/unsubscribe?token=${encodeURIComponent(token)}`, oneClick, env);
    expect(first.status).toBe(200);
    const firstHtml = await first.text();
    expect(firstHtml).not.toContain('class="app-rail"');
    expect((await store.getAccountById(body.account.id))?.notify_email).toBe(0);
    const unsubAudit = await store.listAuditLog({ action: "notify.unsubscribe" });
    expect(unsubAudit).toHaveLength(1);
    expect(unsubAudit[0]).toMatchObject({
      actor_type: "account",
      actor_id: body.account.id,
      target_type: "account",
      target_id: body.account.id,
    });
    expect(JSON.stringify(unsubAudit[0])).not.toContain(token.slice(token.lastIndexOf(".") + 1));
    expect(first.headers.get("Cache-Control")).toBe("no-store");

    const second = await app.request(`/notify/unsubscribe?token=${encodeURIComponent(token)}`, oneClick, env);
    expect(second.status).toBe(200);
    expect((await store.getAccountById(body.account.id))?.notify_email).toBe(0);

    const bad = await app.request("/notify/unsubscribe?token=nope", {}, env);
    expect(bad.status).toBe(400);
    expect(bad.headers.get("Cache-Control")).toBe("no-store");
    expect(await store.listAuditLog({ action: "notify.unsubscribe" })).toHaveLength(2);
  });
});

describe("owner-email switch + re-subscribe", () => {
  const FORM = "application/x-www-form-urlencoded";

  it("POST /v1/account/notify-email persists the switch behind the Origin gate and flashes settings", async () => {
    const { app, env, store } = makeApp();
    Object.assign(env, { EMAIL: { send: async () => ({ messageId: "x" }) }, NOTIFY_FROM: "ops@example.com" });
    const { cookie, body } = await signup(app, env, "switch@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": FORM };
    const notify = async () => (await store.getAccountById(body.account.id))?.notify_email;

    const loggedOut = await app.request(
      "/v1/account/notify-email",
      { method: "POST", headers: { "Content-Type": FORM }, body: "enabled=0" },
      env,
    );
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fsettings");
    expect(await notify()).toBe(1);

    const cross = await app.request(
      "/v1/account/notify-email",
      { method: "POST", headers: { ...headers, Origin: "https://evil.example" }, body: "enabled=0" },
      env,
    );
    expect(cross.status).toBe(403);
    expect(await notify()).toBe(1);

    const off = await app.request("/v1/account/notify-email", { method: "POST", headers, body: "enabled=0" }, env);
    expect(off.status).toBe(302);
    expect(off.headers.get("location")).toBe("/dashboard/settings?flash=notify_email_off");
    expect(await notify()).toBe(0);

    const offPage = await (
      await app.request("/dashboard/settings?flash=notify_email_off", { headers: { Cookie: headers.Cookie } }, env)
    ).text();
    expect(offPage).toContain('action="/v1/account/notify-email"');
    expect(offPage).toContain('name="enabled" value="1"');

    const on = await app.request("/v1/account/notify-email", { method: "POST", headers, body: "enabled=1" }, env);
    expect(on.status).toBe(302);
    expect(on.headers.get("location")).toBe("/dashboard/settings?flash=notify_email_on");
    expect(await notify()).toBe(1);

    const onPage = await (
      await app.request("/dashboard/settings?flash=notify_email_on", { headers: { Cookie: headers.Cookie } }, env)
    ).text();
    expect(onPage).toContain('name="enabled" value="0"');
  });

  it("unsubscribe page offers one-click re-subscribe only to the signed-in owner; token path unchanged", async () => {
    const { app, store } = makeApp();
    const env = testEnv({
      STRIPE_WEBHOOK_SECRET: "whsec_test",
      NOTIFY_UNSUBSCRIBE_SECRET: "unsub-secret",
      APP_URL: "https://neuronpool.example.test",
    });
    const owner = await signup(app, env, "owner-resub@example.com");
    const other = await signup(app, env, "other-resub@example.com");
    const ownerId = owner.body.account.id;
    const token = (await signUnsubscribeToken(ownerId, env))!;
    const url = `/notify/unsubscribe?token=${encodeURIComponent(token)}`;
    const notify = async (id: string) => (await store.getAccountById(id))?.notify_email;

    const asOther = await app.request(url, { method: "POST", headers: { Cookie: `neuronpool_session=${other.cookie}` } }, env);
    expect(asOther.status).toBe(200);
    const otherHtml = await asOther.text();
    expect(otherHtml).not.toContain("data-notify-email-form");
    expect(otherHtml).not.toContain("Email me again");
    expect(await notify(ownerId)).toBe(0);
    expect(await notify(other.body.account.id)).toBe(1);

    const asOwner = await app.request(url, { headers: { Cookie: `neuronpool_session=${owner.cookie}` } }, env);
    expect(asOwner.status).toBe(200);
    expect(asOwner.headers.get("Cache-Control")).toBe("no-store");
    const ownerHtml = await asOwner.text();
    expect(ownerHtml).toContain('action="/v1/account/notify-email"');
    expect(ownerHtml).toContain('name="enabled" value="1"');
    expect(ownerHtml).toContain("owner-resub@example.com");
    expect(ownerHtml).toContain('href="/dashboard/settings"');

    const resub = await app.request(
      "/v1/account/notify-email",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${owner.cookie}`, "Content-Type": FORM },
        body: "enabled=1",
      },
      env,
    );
    expect(resub.status).toBe(302);
    expect(resub.headers.get("location")).toBe("/dashboard/settings?flash=notify_email_on");
    expect(await notify(ownerId)).toBe(1);

    const again = await app.request(url, { method: "POST" }, env);
    expect(again.status).toBe(200);
    const againHtml = await again.text();
    expect(againHtml).not.toContain("data-notify-email-form");
    expect(await notify(ownerId)).toBe(0);
  });
});

describe("sendEmail", () => {
  it("POSTs Resend with text+html and never includes prompt content", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const { fetch, calls } = recordingFetch();
    const result = await sendEmail(
      "quarantine",
      account,
      { host_id: "host_1", model: "neuronpool-tiny-chat", at: NOW },
      { env: notifyEnv(), now: NOW, fetch },
    );
    expect(result).toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(RESEND_API_URL);
    const payload = JSON.parse(calls[0]?.body ?? "{}") as { from: string; to: string[]; subject: string; text: string };
    expect(payload.from).toBe("NeuronPool <notify@example.test>");
    expect(payload.to).toEqual(["owner@example.com"]);
    expect(payload.subject).toBe("NeuronPool: Computer Removed From Network");
    expect(payload.text).toContain("host_1");
    expect(JSON.stringify(calls)).not.toContain("prompt");
    expect(JSON.stringify(calls)).not.toContain("request_json");
  });

  it("does not send when notify_email is off, air-gapped, or the key is missing", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const { fetch, calls } = recordingFetch();
    const data = { host_id: "host_1", at: NOW };

    const disabled = await store.updateAccount(account.id, { notify_email: 0 }, NOW);
    expect(
      await sendEmail("quarantine", disabled!, data, { env: notifyEnv(), now: NOW, fetch }),
    ).toEqual({ sent: false, skipped: "disabled" });

    expect(
      await sendEmail("quarantine", account, data, {
        env: notifyEnv({ AIR_GAPPED: "1" }),
        now: NOW,
        fetch,
      }),
    ).toEqual({ sent: false, skipped: "air_gapped" });

    expect(
      await sendEmail("quarantine", account, data, {
        env: notifyEnv({ RESEND_API_KEY: "" }),
        now: NOW,
        fetch,
      }),
    ).toEqual({ sent: false, skipped: "unconfigured" });
    expect(calls).toEqual([]);
  });

  it("dedupes a second send for the same condition", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const kv = new FakeKV();
    const { fetch, calls } = recordingFetch();
    const deps = { env: notifyEnv(), now: NOW, kv, fetch };
    const data = { host_id: "host_1", at: NOW };
    expect(await sendEmail("quarantine", account, data, deps)).toEqual({ sent: true });
    expect(await sendEmail("quarantine", account, data, deps)).toEqual({ sent: false, skipped: "deduped" });
    expect(calls).toHaveLength(1);
    expect(notifyDedupeKey("quarantine", account.id, data)).toBe("notify:quarantine:host_1");
  });
});

describe("triggers", () => {
  it("quarantine notify fires once when the latch trips, not when already quarantined", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const host = await store.upsertHost(
      hostRow({ id: "host_q", account_id: account.id, reputation: 45, quarantined: 0 }),
    );
    const { fetch, calls } = recordingFetch();
    const kv = new FakeKV();
    const next = applyEvent(host, "mismatch", { confirmed: true });
    expect(justQuarantined(host, next)).toBe(true);
    expect(next.quarantined).toBe(1);

    const first = await notifyIfQuarantined({
      prev: host,
      next,
      host,
      store,
      now: NOW,
      env: notifyEnv(),
      kv,
      fetch,
    });
    expect(first?.sent).toBe(true);
    expect(calls[0]?.body).toContain("Computer: box-host_q");
    expect(calls[0]?.body).not.toContain("Computer: host_q");

    const second = await notifyIfQuarantined({
      prev: next,
      next,
      host,
      store,
      now: NOW,
      env: notifyEnv(),
      kv,
      fetch,
    });
    expect(second).toBeNull();
    expect(calls).toHaveLength(1);

    const off = await store.updateAccount(account.id, { notify_email: 0 }, NOW);
    expect(off?.notify_email).toBe(0);
    const { fetch: fetch2, calls: calls2 } = recordingFetch();
    const skipped = await notifyIfQuarantined({
      prev: { quarantined: 0 },
      next: { quarantined: 1 },
      host,
      store,
      now: NOW,
      env: notifyEnv(),
      fetch: fetch2,
    });
    expect(skipped).toEqual({ sent: false, skipped: "disabled" });
    expect(calls2).toEqual([]);
  });

  it("challenge streak notify fires exactly once at 3 consecutive failures", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const host = await store.upsertHost(hostRow({ id: "host_c", account_id: account.id }));
    const { fetch, calls } = recordingFetch();
    const kv = new FakeKV();
    const env = notifyEnv();

    async function fail(id: string, issued: number) {
      await store.createHostChallenge({
        id,
        host_id: host.id,
        nonce: id,
        issued_at: issued,
        answered_at: null,
        ok: null,
      });
      await store.answerHostChallenge(id, issued + 1, false);
    }

    await fail("c1", 1_000);
    expect(consecutiveChallengeFailures(await store.listRecentHostChallenges(host.id))).toBe(1);
    expect(await notifyIfChallengeStreak({ host, store, now: NOW, env, kv, fetch })).toBeNull();

    await fail("c2", 2_000);
    expect(await notifyIfChallengeStreak({ host, store, now: NOW, env, kv, fetch })).toBeNull();

    await fail("c3", 3_000);
    expect(consecutiveChallengeFailures(await store.listRecentHostChallenges(host.id))).toBe(3);
    expect(CHALLENGE_FAIL_NOTIFY_STREAK).toBe(3);
    const third = await notifyIfChallengeStreak({ host, store, now: NOW, env, kv, fetch });
    expect(third?.sent).toBe(true);
    expect(calls[0]?.body).toContain(`Computer: ${host.hostname}`);
    expect(calls[0]?.body).not.toContain(`Computer: ${host.id}`);

    await fail("c4", 4_000);
    const fourth = await notifyIfChallengeStreak({ host, store, now: NOW, env, kv, fetch });
    expect(fourth).toBeNull();
    expect(calls).toHaveLength(1);

    const chal: HostChallenge = {
      id: "ok",
      host_id: host.id,
      nonce: "n",
      issued_at: 5_000,
      answered_at: 5_001,
      ok: 1,
    };
    expect(consecutiveChallengeFailures([chal])).toBe(0);
  });

  it("payout notify fires once per transfer and respects the disabled flag", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const kv = new FakeKV();
    const { fetch, calls } = recordingFetch();
    const first = await notifyPayoutSent({
      account,
      amount_microusd: 10_000_000,
      now: NOW,
      env: notifyEnv(),
      kv,
      fetch,
      dedupe_id: "payout:acct:2026-W36",
    });
    expect(first?.sent).toBe(true);
    const second = await notifyPayoutSent({
      account,
      amount_microusd: 10_000_000,
      now: NOW,
      env: notifyEnv(),
      kv,
      fetch,
      dedupe_id: "payout:acct:2026-W36",
    });
    expect(second).toEqual({ sent: false, skipped: "deduped" });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.body ?? "{}").text).toContain("$10.00");

    await store.updateAccount(account.id, { notify_email: 0 }, NOW);
    const off = (await store.getAccountById(account.id))!;
    const { fetch: fetch2, calls: calls2 } = recordingFetch();
    expect(
      await notifyPayoutSent({
        account: off,
        amount_microusd: 10_000_000,
        now: NOW,
        env: notifyEnv(),
        fetch: fetch2,
        dedupe_id: "payout:other",
      }),
    ).toEqual({ sent: false, skipped: "disabled" });
    expect(calls2).toEqual([]);
  });
});

function recordingSender(opts: { fail?: boolean } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const sender = {
    send: async (message: unknown) => {
      if (opts.fail) throw new Error("recipient address not verified");
      sent.push(message as Record<string, unknown>);
      return { messageId: "msg_1" };
    },
  } as unknown as NonNullable<NotifyEnv["EMAIL"]>;
  return { sender, sent };
}

describe("sendEmail transports (Cloudflare Email Service by default)", () => {
  it("picks the transport: Resend only on explicit key, else the EMAIL binding, else none", () => {
    const { sender } = recordingSender();
    const NOTIFY_FROM = "ops@example.com";
    expect(emailTransport({})).toBeNull();
    expect(emailTransport({ EMAIL: sender, RESEND_API_KEY: "re_x" })).toBeNull();
    expect(emailTransport({ RESEND_API_KEY: "   ", NOTIFY_FROM })).toBeNull();
    expect(emailTransport({ EMAIL: sender, NOTIFY_FROM })).toBe("cloudflare");
    expect(emailTransport({ EMAIL: sender, RESEND_API_KEY: "re_x", NOTIFY_FROM })).toBe("resend");
  });

  it("parses the from mailbox into the binding's structured address", () => {
    expect(parseMailbox("NeuronPool <notify@example.test>")).toEqual({ name: "NeuronPool", email: "notify@example.test" });
    expect(parseMailbox('"Ops Team" <ops@example.com>')).toEqual({ name: "Ops Team", email: "ops@example.com" });
    expect(parseMailbox(" ops@example.com ")).toBe("ops@example.com");
    expect(parseMailbox("<ops@example.com>")).toBe("ops@example.com");
  });

  it("sends through the EMAIL binding without any API key or outbound fetch", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const { fetch, calls } = recordingFetch();
    const { sender, sent } = recordingSender();
    const kv = new FakeKV();
    const result = await sendEmail(
      "quarantine",
      account,
      { host_id: "host_1", model: "neuronpool-tiny-chat", at: NOW },
      { env: notifyEnv({ RESEND_API_KEY: undefined, EMAIL: sender }), now: NOW, kv, fetch },
    );
    expect(result).toEqual({ sent: true });
    expect(calls).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.from).toEqual({ name: "NeuronPool", email: "notify@example.test" });
    expect(sent[0]?.to).toBe("owner@example.com");
    expect(sent[0]?.subject).toBe("NeuronPool: Computer Removed From Network");
    expect(String(sent[0]?.text)).toContain("host_1");
    expect(String(sent[0]?.html)).toContain("host_1");
    expect(JSON.stringify(sent)).not.toContain("prompt");
    expect(kv.store.size).toBe(1);
  });

  it("honours NOTIFY_FROM as a bare address and skips when air-gapped", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const { sender, sent } = recordingSender();
    const data = { host_id: "host_1", at: NOW };
    expect(
      await sendEmail("quarantine", account, data, {
        env: notifyEnv({ RESEND_API_KEY: undefined, EMAIL: sender, NOTIFY_FROM: "alerts@example.test" }),
        now: NOW,
      }),
    ).toEqual({ sent: true });
    expect(sent[0]?.from).toBe("alerts@example.test");
    expect(
      await sendEmail("quarantine", account, data, {
        env: notifyEnv({ RESEND_API_KEY: undefined, EMAIL: sender, AIR_GAPPED: "1" }),
        now: NOW,
      }),
    ).toEqual({ sent: false, skipped: "air_gapped" });
    expect(sent).toHaveLength(1);
  });

  it("a rejected binding send is http_error and leaves no dedupe marker", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const { sender } = recordingSender({ fail: true });
    const kv = new FakeKV();
    expect(
      await sendEmail(
        "quarantine",
        account,
        { host_id: "host_1", at: NOW },
        { env: notifyEnv({ RESEND_API_KEY: undefined, EMAIL: sender }), now: NOW, kv },
      ),
    ).toEqual({ sent: false, skipped: "http_error" });
    expect(kv.store.size).toBe(0);
  });

  it("RESEND_API_KEY is an explicit opt-in that bypasses the binding", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("owner@example.com", "pw", NOW);
    const { fetch, calls } = recordingFetch();
    const { sender, sent } = recordingSender();
    expect(
      await sendEmail(
        "quarantine",
        account,
        { host_id: "host_1", at: NOW },
        { env: notifyEnv({ EMAIL: sender }), now: NOW, fetch },
      ),
    ).toEqual({ sent: true });
    expect(sent).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(RESEND_API_URL);
  });
});
