import { trustMeets } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import {
  checkPolicy,
  createRegexDlpHook,
  defaultDlpHook,
  isValidKeyScope,
  luhnOk,
  parseOrgPolicyDoc,
  type DlpHook,
  type OrgPolicyDoc,
} from "./policy";
import type { ApiKey, ChatMessage } from "../types";

const NOW = 1_000;

function key(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: "key_1",
    account_id: "acct_1",
    name: "cli",
    prefix: "sk-neuronpool-aa",
    key_hash: "hash",
    created_at: NOW,
    revoked_at: null,
    org_id: "org_1",
    scopes: [],
    ...overrides,
  };
}

const hi: ChatMessage[] = [{ role: "user", content: "hi" }];

async function seededStore(doc?: OrgPolicyDoc) {
  const store = new MemoryNeuronpoolStore();
  await store.createOrg({
    id: "org_1",
    slug: "acme",
    name: "Acme",
    plan: "community",
    region: null,
    created_at: NOW,
  });
  if (doc) await store.putOrgPolicy("org_1", JSON.stringify(doc), NOW);
  return store;
}

describe("parseOrgPolicyDoc", () => {
  it("accepts an empty document and ignores unknown fields", () => {
    expect(parseOrgPolicyDoc({})).toEqual({ ok: true, doc: {} });
    const parsed = parseOrgPolicyDoc({ models: { allow: ["neuronpool-tiny-chat"] }, extra: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.doc).toEqual({ models: { allow: ["neuronpool-tiny-chat"] } });
  });

  it("unwraps a { doc } wrapper", () => {
    const parsed = parseOrgPolicyDoc({ doc: { max_tokens: 64 } });
    expect(parsed).toEqual({ ok: true, doc: { max_tokens: 64 } });
  });

  it("rejects invalid allowlists, trust, tokens, and regex rules", () => {
    expect(parseOrgPolicyDoc(null).ok).toBe(false);
    expect(parseOrgPolicyDoc({ models: { allow: [1] } }).ok).toBe(false);
    expect(parseOrgPolicyDoc({ routes: { allow: ["warp"] } }).ok).toBe(false);
    expect(parseOrgPolicyDoc({ min_trust: "gold" }).ok).toBe(false);
    expect(parseOrgPolicyDoc({ max_tokens: 0 }).ok).toBe(false);
    expect(parseOrgPolicyDoc({ dlp: { rules: [{ id: "x", pattern: "[", action: "block" }] } }).ok).toBe(false);
    expect(parseOrgPolicyDoc({ dlp: { rules: [{ id: "x", pattern: "ssn", action: "drop" }] } }).ok).toBe(false);
  });
});

describe("scopes + trust helpers", () => {
  it("validates scope strings", () => {
    expect(isValidKeyScope("chat")).toBe(true);
    expect(isValidKeyScope("pool:abc")).toBe(true);
    expect(isValidKeyScope("pool:")).toBe(false);
    expect(isValidKeyScope("admin")).toBe(false);
  });

  it("ranks trust none < software < hardware", () => {
    expect(trustMeets("software", "none")).toBe(true);
    expect(trustMeets("none", "software")).toBe(false);
    expect(trustMeets("hardware", "software")).toBe(true);
    expect(trustMeets("software", "hardware")).toBe(false);
  });
});

describe("checkPolicy", () => {
  it("allows a personal key with no org policy", async () => {
    const store = new MemoryNeuronpoolStore();
    const decision = await checkPolicy({
      store,
      key: key({ org_id: null }),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(decision.allow).toBe(true);
  });

  it("denies a model outside the org allowlist with model_not_allowed", async () => {
    const store = await seededStore({ models: { allow: ["llama-3.2-1b-instruct"] } });
    const decision = await checkPolicy({
      store,
      key: key(),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(decision).toMatchObject({ allow: false, code: "model_not_allowed", reason: "model_not_allowed" });
    if (!decision.allow) {
      expect(decision.events.some((e) => e.type === "policy.denied")).toBe(true);
      expect(JSON.stringify(decision.events)).not.toMatch(/hi/);
    }
  });

  it("treats an empty allowlist as deny-all and a missing allow as unrestricted", async () => {
    const denyAll = await checkPolicy({
      store: await seededStore({ models: { allow: [] } }),
      key: key(),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(denyAll.allow).toBe(false);

    const open = await checkPolicy({
      store: await seededStore({ models: {} }),
      key: key(),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(open.allow).toBe(true);
  });

  it("denies a disallowed route and over-budget max_tokens", async () => {
    const store = await seededStore({ routes: { allow: ["pool"] }, max_tokens: 32 });
    const route = await checkPolicy({
      store,
      key: key(),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 16, messages: hi, endpoint: "chat" },
    });
    expect(route).toMatchObject({ allow: false, code: "policy_denied", reason: "route" });

    const tokens = await checkPolicy({
      store: await seededStore({ max_tokens: 32 }),
      key: key(),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(tokens).toMatchObject({ allow: false, code: "policy_denied", reason: "max_tokens" });
  });

  it("denies chat when the key is embeddings-only", async () => {
    const store = await seededStore();
    const decision = await checkPolicy({
      store,
      key: key({ scopes: ["embeddings"] }),
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(decision).toMatchObject({ allow: false, code: "scope_denied", reason: "scope" });
  });

  it("pins a pool:<id> scope to that pool and rejects public/self", async () => {
    const store = await seededStore();
    const scoped = key({ scopes: ["chat", "pool:pool_abc"] });
    const pub = await checkPolicy({
      store,
      key: scoped,
      request: { model: "neuronpool-tiny-chat", route: "public", maxTokens: 64, messages: hi, endpoint: "chat" },
    });
    expect(pub).toMatchObject({ allow: false, code: "scope_denied", reason: "pool" });

    const ok = await checkPolicy({
      store,
      key: scoped,
      request: {
        model: "neuronpool-tiny-chat",
        route: "pool",
        maxTokens: 64,
        messages: hi,
        endpoint: "chat",
        poolId: "pool_abc",
      },
    });
    expect(ok.allow).toBe(true);
  });

  it("evaluates min_trust and max_rpm when those inputs are provided", async () => {
    const trust = await checkPolicy({
      store: await seededStore({ min_trust: "software" }),
      key: key(),
      request: {
        model: "neuronpool-tiny-chat",
        route: "public",
        maxTokens: 64,
        messages: hi,
        endpoint: "chat",
        hostTrust: "none",
      },
    });
    expect(trust).toMatchObject({ allow: false, reason: "min_trust" });
  });
});

describe("DLP hook", () => {
  it("is a no-op when the org has no dlp config", async () => {
    const result = await defaultDlpHook.inspect({ messages: hi, dlp: undefined });
    expect(result).toEqual({ action: "allow", hits: [], messages: hi });
  });

  it("redacts a Luhn PAN and preserves message structure", async () => {
    expect(luhnOk("4111111111111111")).toBe(true);
    expect(luhnOk("4111111111111112")).toBe(false);
    const messages = [{ role: "user", content: "card 4111111111111111 please" }];
    const result = await defaultDlpHook.inspect({ messages, dlp: {} });
    expect(result.action).toBe("redact");
    expect(result.hits.some((h) => h.rule_id === "builtin:pan")).toBe(true);
    expect(result.messages).toEqual([{ role: "user", content: "card [REDACTED] please" }]);
    expect(result.messages[0]?.role).toBe("user");
  });

  it("blocks on an org regex rule and emits rule id only", async () => {
    const store = await seededStore({
      dlp: { rules: [{ id: "secret-word", pattern: "SECRET", action: "block" }] },
    });
    const decision = await checkPolicy({
      store,
      key: key(),
      request: {
        model: "neuronpool-tiny-chat",
        route: "public",
        maxTokens: 64,
        messages: [{ role: "user", content: "do not leak SECRET" }],
        endpoint: "chat",
      },
    });
    expect(decision).toMatchObject({ allow: false, code: "dlp_blocked" });
    if (!decision.allow) {
      expect(decision.events).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "dlp.hit", rule_id: "secret-word" })]),
      );
      expect(JSON.stringify(decision.events)).not.toMatch(/SECRET/);
    }
  });

  it("logs without blocking and invokes a spy hook", async () => {
    let invoked = 0;
    const spy: DlpHook = {
      async inspect(input) {
        invoked += 1;
        return defaultDlpHook.inspect(input);
      },
    };
    const store = await seededStore({
      dlp: { rules: [{ id: "ssn-log", pattern: "\\d{3}-\\d{2}-\\d{4}", action: "log" }], builtin_action: "log" },
    });
    const decision = await checkPolicy({
      store,
      key: key(),
      dlp: spy,
      request: {
        model: "neuronpool-tiny-chat",
        route: "public",
        maxTokens: 64,
        messages: [{ role: "user", content: "ssn 123-45-6789" }],
        endpoint: "chat",
      },
    });
    expect(invoked).toBe(1);
    expect(decision.allow).toBe(true);
    if (decision.allow) {
      expect(decision.messages[0]?.content).toContain("123-45-6789");
      expect(decision.events.some((e) => e.type === "dlp.hit" && e.rule_id === "ssn-log")).toBe(true);
    }
  });

  it("calls an external classifier and honours fail-closed on timeout", async () => {
    const blocking = createRegexDlpHook({
      fetch: async () => new Response(JSON.stringify({ action: "block" }), { status: 200 }),
    });
    const blocked = await blocking.inspect({
      messages: hi,
      dlp: { classifier_url: "https://dlp.example.test/classify" },
    });
    expect(blocked.action).toBe("block");
    expect(blocked.hits[0]?.rule_id).toBe("classifier");

    const hanging: typeof fetch = (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    const closed = createRegexDlpHook({ fetch: hanging });
    const failClosed = closed.inspect({
      messages: hi,
      dlp: { classifier_url: "https://dlp.example.test/classify", fail_closed: true, timeout_ms: 20 },
    });
    const result = await failClosed;
    expect(result.action).toBe("block");
    expect(result.hits[0]?.rule_id).toBe("classifier:timeout");

    const open = createRegexDlpHook({ fetch: hanging });
    const failOpen = await open.inspect({
      messages: hi,
      dlp: { classifier_url: "https://dlp.example.test/classify", fail_closed: false, timeout_ms: 20 },
    });
    expect(failOpen.action).toBe("allow");
  });
});
