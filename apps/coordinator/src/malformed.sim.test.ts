import { beforeAll, describe, expect, it, vi } from "vitest";
import { bodyLimit } from "./hardening";
import { hasSentence, sentenceFor, speaksToPrograms } from "./api-errors";
import { createApp } from "./app";
import { MemoryJobHub } from "./jobs/job-hub";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import { seeded, signup, testEnv } from "./test-helpers";

const NOW = Date.UTC(2026, 11, 21, 9);
const FIELDS = ["name", "model", "messages", "input", "prompt", "email", "password", "code", "role", "amount", "scopes", "computers", "pool_id", "org_id", "rpm", "tpm", "max_tokens", "hosts", "url", "kind", "stream", "tools", "file", "region", "models", "keys", "hours"];

function anything(random: () => number, depth = 0): unknown {
  const simple = [null, true, false, 0, -1, 1.5, 9e15, "", "x", "\u0000", "é".repeat(40), "../../x", [], {}];
  const roll = random();
  if (depth > 2 || roll < 0.7) return simple[Math.floor(random() * simple.length)];
  if (roll < 0.85) return Array.from({ length: Math.floor(random() * 3) }, () => anything(random, depth + 1));
  return object(random, depth + 1);
}

function object(random: () => number, depth = 0): Record<string, unknown> {
  return Object.fromEntries(FIELDS.filter(() => random() < 0.35).map((name) => [name, anything(random, depth)]));
}

const JSON_TYPE = "application/json";
const BARE = /^[a-z0-9_]*$/;

function unclear(path: string, text: string): string | null {
  const { error, message, type } = JSON.parse(text) as { error?: unknown; message?: unknown; type?: unknown };
  const said = typeof error === "string" ? { code: error, message } : ((error ?? {}) as { code?: unknown; message?: unknown; type?: unknown; param?: unknown });
  if (typeof said.message !== "string" || BARE.test(said.message)) return "gave no sentence";
  if (typeof said.code === "string" && !hasSentence(said.code) && said.message === sentenceFor(said.code)) return "has a code without wording";
  if (typeof error === "string") return null;
  if (typeof (said as { type?: unknown }).type !== "string") return "named no type";
  if (path === "/v1/messages") return type === "error" ? null : "is not shaped for this address";
  return "param" in said && "code" in said ? null : "left out param or code";
}

const FIXED: [string, string, string | undefined][] = [
  ["nothing", JSON_TYPE, undefined],
  ["null", JSON_TYPE, "null"],
  ["a list", JSON_TYPE, "[]"],
  ["a list of null", JSON_TYPE, "[null]"],
  ["a number", JSON_TYPE, "7"],
  ["words", JSON_TYPE, '"words"'],
  ["half an object", JSON_TYPE, '{"name":'],
  ["a form with no boundary", "multipart/form-data", "x"],
  ["a form cut short", "multipart/form-data; boundary=b", '--b\r\nContent-Disposition: form-data; name="name"\r\n\r\nx'],
  ["no type", "", "null"],
];

describe("requests that make no sense", () => {
  let app: ReturnType<typeof createApp>;
  let env: ReturnType<typeof testEnv>;
  let cookie = "";
  let key = "";
  let token = "";
  let count = 0;
  let ids: Record<string, string> = {};
  const store = new MemoryNeuronpoolStore();
  let routes: { method: string; path: string }[] = [];

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    env = testEnv();
    const nowhere = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW, hubFetch: nowhere as never, outsideFetch: nowhere });
    await fresh();
    const seen = new Set<string>();
    routes = app.routes.filter(({ method, path }) => {
      const name = `${method} ${path}`;
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method) || path.includes("*") || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
  });

  async function fresh() {
    cookie = (await signup(app, env, `m${Math.floor(performance.now() * 1_000)}@example.com`)).cookie;
    const made = await app.request("/v1/api-keys", { method: "POST", headers: { "Content-Type": JSON_TYPE, Cookie: `neuronpool_session=${cookie}` }, body: "{}" }, env);
    key = ((await made.json()) as { key: string }).key;
    await belongings();
  }

  const make = async (path: string, body: unknown): Promise<any> => {
    const res = await app.request(path, { method: "POST", headers: { "Content-Type": JSON_TYPE, Cookie: `neuronpool_session=${cookie}` }, body: JSON.stringify(body) }, env);
    return res.ok ? res.json() : {};
  };

  async function belongings() {
    count += 1;
    const [pool, org, spare, computer] = await Promise.all([make("/v1/pools", { name: `P${count}` }), make("/v1/orgs", { name: `O${count}` }), make("/v1/api-keys", {}), make("/v1/host-tokens", {})]);
    token = computer.token ?? token;
    const id = `c${count}`;
    const owner = ((await (await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).json().catch(() => ({}))) as any).account?.id;
    if (owner) await store.upsertHost({ id, account_id: owner, os: "linux", hostname: id, runner: "llamacpp", models_json: "[]", last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW });
    ids = { pools: pool.pool?.id ?? "x", orgs: org.org?.id ?? "x", "api-keys": spare.id ?? "x", hosts: owner ? id : "x" };
  }

  async function signedIn(): Promise<boolean> {
    const res = await app.request("/v1/api-keys", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    return res.status === 200;
  }

  async function send(route: { method: string; path: string }, type: string, body: string | undefined, by: "cookie" | "key" | "token") {
    const headers: Record<string, string> = { ...(type ? { "Content-Type": type } : {}), ...(by === "cookie" ? { Cookie: `neuronpool_session=${cookie}` } : { Authorization: `Bearer ${by === "key" ? key : token}` }) };
    const res = await app.request(route.path.replace(/([a-z-]+)\/:[A-Za-z]+(\{[^}]*\})?/g, (_, of: string) => `${of}/${ids[of] ?? "x"}`).replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x"), { method: route.method, headers, body }, env);
    if (res.status === 401 && by === "cookie" && !(await signedIn())) await fresh();
    if (route.method === "DELETE" || /leave|remove|delete|transfer/.test(route.path)) await belongings();
    const text = (res.headers.get("Content-Type") ?? "").includes("json") ? await res.text() : "";
    const problem = res.status === 500 ? "broke" : text.includes("[object Object]") ? "kept an object as text" : res.status >= 400 && speaksToPrograms(route.path) ? unclear(route.path, text) : null;
    return problem ? `${route.method} ${route.path} ${res.status} ${problem} ${text.slice(0, 160)}` : null;
  }

  it("covers every route that changes something", () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it.each(FIXED)("never break a route: %s", async (_, type, body) => {
    const broken: string[] = [];
    for (const by of ["cookie", "key", "token"] as const) {
      await fresh();
      for (const route of routes) {
        const failed = await send(route, type, body, by);
        if (failed) broken.push(`${by} ${failed}`);
      }
    }
    expect(broken).toEqual([]);
  }, 30_000);

  it.each([9_601, 9_602, 9_603, 9_604, 9_605, 9_606])("never break a route: fields of the wrong kind (seed %i)", async (seed) => {
    const random = seeded(seed);
    const broken: string[] = [];
    for (const by of ["cookie", "key", "token"] as const) {
      await fresh();
      for (const route of routes) {
        const body = JSON.stringify(object(random));
        const failed = await send(route, JSON_TYPE, body, by);
        if (failed) broken.push(`${by} ${failed} ${body.slice(0, 200)}`);
      }
    }
    expect(broken).toEqual([]);
  }, 30_000);

  it.each([
    ["lists inside lists", () => `${"[".repeat(6_000)}${"]".repeat(6_000)}`],
    ["objects inside objects", () => `${'{"a":'.repeat(6_000)}1${"}".repeat(6_000)}`],
    ["a list of nothing", () => "[null]"],
    ["a list of lists", () => "[[],[[null]]]"],
  ])("never break a route: %s in every field", async (_, value) => {
    const names = [...FIELDS, "host_id", "org", "userName", "displayName", "Operations", "members", "emails", "answer", "content", "examples", "request", "system"];
    const body = `{${names.map((name) => `"${name}":${value()}`).join(",")}}`;
    const broken: string[] = [];
    for (const by of ["cookie", "key", "token"] as const) {
      await fresh();
      for (const route of routes) {
        const failed = await send(route, JSON_TYPE, body, by);
        if (failed) broken.push(`${by} ${failed}`);
      }
    }
    expect(broken).toEqual([]);
  }, 60_000);

  it("are refused past the size limit even when they do not say how long they are", async () => {
    for (const path of ["/v1/pools", "/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/completions", "/v1/embeddings"]) {
      const limit = bodyLimit("POST", path);
      for (const type of [JSON_TYPE, "text/plain", ""]) {
        let made = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            made += 65_536;
            controller.enqueue(new Uint8Array(65_536).fill(32));
            if (made > 40 * limit) controller.close();
          },
        });
        const res = await app.request(new Request(`https://pool.test${path}`, { method: "POST", body, duplex: "half", headers: { Authorization: `Bearer ${key}`, ...(type ? { "Content-Type": type } : {}) } } as RequestInit), undefined, env);
        expect(res.status, `${path} ${type}`).toBe(413);
        expect(made, `${path} ${type}`).toBeLessThan(2 * limit);
      }
    }
  });

  it("are told when nothing is at an address", async () => {
    for (const [method, path] of [["GET", "/v1/nothing"], ["POST", "/v1/chat/completion"], ["DELETE", "/openrouter/nothing"]] as const) {
      const res = await app.request(path, { method }, env);
      expect([res.status, await res.json()]).toEqual([404, { error: { message: `Nothing is at ${method} ${path}. Check the address.`, type: "invalid_request_error", param: null, code: "unknown_url" } }]);
    }
  });

  it("are refused by the name of the field when words were expected", async () => {
    const headers = { "Content-Type": JSON_TYPE, Cookie: `neuronpool_session=${cookie}` };
    const org = await app.request("/v1/orgs", { method: "POST", headers, body: JSON.stringify({ name: "Acme", region: { a: 1 } }) }, env);
    expect([org.status, await org.json()]).toEqual([400, { error: { message: "region must be text.", type: "invalid_request_error", param: "region", code: "invalid_type" } }]);
    for (const [region, saved] of [["EU", "eu"], [" us ", "us"], ["auto", "auto"], ["", null]] as const) {
      const res = await app.request("/v1/orgs", { method: "POST", headers, body: JSON.stringify({ name: "Acme", region }) }, env);
      expect(((await res.json()) as { org: { region: string | null } }).org.region).toBe(saved);
    }
    const unknown = await app.request("/v1/orgs", { method: "POST", headers, body: JSON.stringify({ name: "Acme", region: "europe" }) }, env);
    expect(await unknown.json()).toMatchObject({ error: "invalid_region", message: "region must be us, eu or auto." });
  });

  it("get a directory's own kind of refusal when a company's directory sends them", async () => {
    await fresh();
    const { token: directory } = await make(`/v1/orgs/${ids.orgs}/scim/token`, {});
    await store.upsertOrgSsoConfig({ org_id: ids.orgs!, protocol: "oidc", domain: "odd.test", domain_verified_at: NOW, created_at: NOW, updated_at: NOW } as never);
    const headers = { "Content-Type": JSON_TYPE, Authorization: `Bearer ${directory}` };
    const ask = (method: string, path: string, body: string) => app.request(path, { method, headers, body }, env);
    const user = ((await (await ask("POST", "/scim/v2/Users", JSON.stringify({ userName: "a@odd.test" }))).json()) as { id: string }).id;
    const group = ((await (await ask("POST", "/scim/v2/Groups", JSON.stringify({ displayName: "G" }))).json()) as { id: string }).id;
    expect([typeof user, typeof group]).toEqual(["string", "string"]);
    const deep = `${"[".repeat(6_000)}${"]".repeat(6_000)}`;
    const bodies = [
      '{"Operations":[null]}',
      `{"Operations":[{"op":${deep}}]}`,
      `{"Operations":[{"op":"replace","path":"displayName","value":${deep}}]}`,
      `{"userName":${deep},"displayName":${deep}}`,
      '{"userName":"b@odd.test","displayName":"G","members":[null],"emails":[null]}',
      `{"userName":"c@odd.test","displayName":"H","members":[{"value":${deep}}],"emails":[{"value":${deep}}]}`,
    ];
    const refused: number[] = [];
    for (const [at, body] of bodies.entries()) {
      for (const [method, path] of [["POST", "/scim/v2/Users"], ["PUT", `/scim/v2/Users/${user}`], ["PATCH", `/scim/v2/Users/${user}`], ["POST", "/scim/v2/Groups"], ["PUT", `/scim/v2/Groups/${group}`], ["PATCH", `/scim/v2/Groups/${group}`]] as const) {
        const res = await ask(method, path, body);
        const said = `${method} ${path} ${body.slice(0, 60)} ${res.status}`;
        expect(res.status, said).toBeLessThan(500);
        if (res.status < 400) continue;
        refused.push(at);
        expect(await res.json(), said).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: String(res.status) });
      }
    }
    expect(new Set(refused).size).toBeGreaterThanOrEqual(5);
  });

  it("still work without a length when they are small", async () => {
    const body = new Blob([JSON.stringify({ name: "small" })]).stream();
    const res = await app.request(new Request("https://pool.test/v1/api-keys", { method: "POST", body, duplex: "half", headers: { "Content-Type": JSON_TYPE, Cookie: `neuronpool_session=${cookie}` } } as RequestInit), undefined, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: "small" });
  });
});
