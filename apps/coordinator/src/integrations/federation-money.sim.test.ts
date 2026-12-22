import { describe, expect, it } from "vitest";
import { createApp, expireStale } from "../app";
import { buyerBalance, creditAccount } from "../billing/metering";
import { usualTokens } from "../billing/token-count";
import { getModel, priceForModel } from "../catalog";
import { signCoordinator } from "../hosts/coordinator-key";
import { estPromptTokens } from "../http";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, seeded, signup, testEnv } from "../test-helpers";
import { federationSignMessage } from "./federation/sign";
import { CAPACITY_SIGN_DOMAIN, signCapacitySummary, type CapacitySummary } from "./federation/summary";

const STARTS_AT = Date.UTC(2026, 11, 21, 9);
const MODEL = "neuronpool-tiny-chat";
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 3) }, (_, index) => 7_301 + index);
const PEER_SEED = btoa(String.fromCharCode(7, ...new Uint8Array(31)));

type Partner = { reply: "answers" | "streams" | "garbled" | "refuses" | "unreachable" | "stalls" | "silent" | "breaks" | "uncounted"; prompt: number; completion: number; stopped?: number; asked: Array<{ max_tokens?: number; messages: Array<{ content: string }> }> };

class World {
  now = STARTS_AT;
  partner: Partner = { reply: "answers", prompt: 4, completion: 2, asked: [] };
  env = testEnv({ FEDERATION_KEY: "fed-shared", OPS_KEY: "ops-secret" });
  app: ReturnType<typeof createApp>;

  constructor(
    readonly store: NeuronpoolStore,
    readonly random: () => number,
    readonly name: string,
  ) {
    this.app = createApp({
      store,
      jobs: new MemoryJobHub(),
      now: () => this.now,
      federationFetch: async (url, init) => {
        if (!String(url).includes("/v1/chat/completions")) return Response.json(await this.summary());
        this.partner.asked.push(JSON.parse(String(init?.body)));
        const usage = { prompt_tokens: this.partner.prompt, completion_tokens: this.partner.completion };
        if (this.partner.reply === "unreachable") throw new Error("connect failed");
        if (this.partner.reply === "refuses") return Response.json({ error: "busy" }, { status: 503 });
        if (this.partner.reply === "garbled") return new Response("<html>bad gateway</html>", { status: 200, headers: { "Content-Type": "application/json" } });
        if (this.partner.reply === "answers") return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "from the partner" } }], usage });
        const { reply } = this.partner;
        const words = reply === "silent" ? "" : `data: {"choices":[{"delta":{"content":"from the partner"}}]}\n\n`;
        const ending = reply === "streams" ? `data: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n` : reply === "uncounted" ? "data: [DONE]\n\n" : "";
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            if (!sent && words + ending) controller.enqueue(new TextEncoder().encode(words + ending));
            else if (reply === "streams" || reply === "uncounted") controller.close();
            else if (reply === "breaks") controller.error(new Error("cut off"));
            else return new Promise<void>(() => undefined);
            sent = true;
          },
          cancel: () => {
            this.partner.stopped = (this.partner.stopped ?? 0) + 1;
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
  }

  private async summary(): Promise<CapacitySummary> {
    const env = { COORDINATOR_SIGNING_KEY: PEER_SEED, APP_NAME: "Peer", APP_URL: "https://peer.test" };
    const signed = await signCapacitySummary(new MemoryNeuronpoolStore(), env, this.now, "https://peer.test/");
    const { signature: _dropped, ...rest } = signed;
    const payload = { ...rest, models: rest.models.map((model) => (model.id === MODEL ? { ...model, ready: 2 } : model)) };
    return { ...payload, signature: signCoordinator(federationSignMessage(CAPACITY_SIGN_DOMAIN, payload), env) };
  }

  async buyer(name: string, credits: number) {
    const { cookie, body } = await signup(this.app, this.env, `${name}-${this.name}@example.com`);
    if (credits > 0) await creditAccount(this.store, body.account.id, credits, "credit_pack", `seed-${body.account.id}`, this.now);
    const made = await this.app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" }, this.env);
    return { id: body.account.id as string, cookie, key: (await json<{ key: string }>(made)).key };
  }

  async joinPartner(): Promise<void> {
    const res = await this.app.request(
      "/v1/federation/peers",
      { method: "POST", headers: { Authorization: "Bearer ops-secret", "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://peer.test" }) },
      this.env,
    );
    expect(res.status).toBeLessThan(300);
  }

  ask(key: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
    return this.app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], ...extra }), signal },
      this.env,
    );
  }

  shuffled<T>(items: readonly T[]): T[] {
    const list = [...items];
    for (let index = list.length - 1; index > 0; index--) {
      const pick = Math.floor(this.random() * (index + 1));
      [list[index], list[pick]] = [list[pick]!, list[index]!];
    }
    return list;
  }

  async held(accountId: string): Promise<number> {
    return Math.abs(await this.store.getBalance(accountId, ["reserve", "release"]));
  }
}

const stores: Array<[string, () => Promise<{ store: NeuronpoolStore; close(): void }>]> = [
  ["memory", async () => ({ store: new MemoryNeuronpoolStore(), close() {} })],
  [
    "d1",
    async () => {
      const db = await startSqlite();
      return { store: new D1Store(db.d1), close: () => db.close() };
    },
  ],
];

describe.each(stores)("paying for answers from a partner network on %s", (storeName, open) => {
  const scenario = (title: string, run: (world: World) => Promise<void>) =>
    it.each(SEEDS)(`${title} (seed %i)`, { timeout: 30_000 }, async (seed) => {
      const { store, close } = await open();
      try {
        await run(new World(store, seeded(seed), `${storeName}-${seed}`));
      } finally {
        close();
      }
    });

  scenario("never charges past what was held, whatever the partner reports", async (world) => {
    await world.joinPartner();
    const model = (await getModel(world.store, MODEL))!;
    const limit = 50 + Math.floor(world.random() * 200);
    const credits = priceForModel(model, 1, limit) * (2 + Math.floor(world.random() * 3));
    const buyer = await world.buyer("buyer", credits);
    world.partner.prompt = 5_000_000 + Math.floor(world.random() * 5_000_000);
    world.partner.completion = 80_000_000;
    world.partner.reply = world.random() < 0.5 ? "answers" : "streams";

    let answered = 0;
    for (let round = 0; round < 8; round++) {
      const res = await world.ask(buyer.key, { max_tokens: limit, stream: world.partner.reply === "streams" });
      if (res.status !== 200) break;
      expect(await res.text()).toContain("from the partner");
      answered += 1;
      expect(await buyerBalance(world.store, buyer.id)).toBeGreaterThanOrEqual(0);
    }
    expect(answered).toBeGreaterThan(0);
    expect(answered).toBeLessThan(8);
    expect(world.partner.asked.every((sent) => sent.max_tokens === limit)).toBe(true);
    expect(await world.held(buyer.id)).toBe(0);
    const settlements = await world.store.listFederationSettlements();
    expect(settlements).toHaveLength(answered);
    for (const row of settlements) {
      expect(row.completion_tokens).toBe(limit);
      expect(row.gross_microusd).toBeLessThanOrEqual(priceForModel(model, 1, limit));
      expect(row.peer_share_microusd).toBeLessThanOrEqual(row.gross_microusd);
    }
    expect(credits - (await buyerBalance(world.store, buyer.id))).toBe(settlements.reduce((sum, row) => sum + row.gross_microusd, 0));
  });

  scenario("charges an honest partner answer at the listed price and keeps nothing held", async (world) => {
    await world.joinPartner();
    const model = (await getModel(world.store, MODEL))!;
    const buyer = await world.buyer("buyer", 10_000_000);
    world.partner.prompt = 3 + Math.floor(world.random() * 40);
    world.partner.completion = 1 + Math.floor(world.random() * 60);
    world.partner.reply = world.random() < 0.5 ? "answers" : "streams";
    const res = await world.ask(buyer.key, { stream: world.partner.reply === "streams" });
    expect(res.status).toBe(200);
    await res.text();
    const price = priceForModel(model, world.partner.prompt, world.partner.completion);
    expect(await buyerBalance(world.store, buyer.id)).toBe(10_000_000 - price);
    expect(await world.held(buyer.id)).toBe(0);
    expect((await world.store.listFederationSettlements())[0]?.gross_microusd).toBe(price);
  });

  scenario("gives the hold back when the partner fails or never finishes", async (world) => {
    await world.joinPartner();
    const buyer = await world.buyer("buyer", 10_000_000);
    for (const reply of world.shuffled(["garbled", "refuses", "unreachable"] as const)) {
      world.partner.reply = reply;
      expect((await world.ask(buyer.key)).status).not.toBe(200);
      expect(await world.held(buyer.id)).toBe(0);
      expect(await buyerBalance(world.store, buyer.id)).toBe(10_000_000);
    }
    world.partner.reply = "breaks";
    await (await world.ask(buyer.key, { stream: true })).text().catch(() => "");
    expect(await world.held(buyer.id)).toBe(0);
    expect(await buyerBalance(world.store, buyer.id)).toBe(10_000_000);
    expect(await world.store.listFederationSettlements()).toHaveLength(0);
  });

  scenario("charges a reader who leaves for the words that arrived, and stops the partner", async (world) => {
    await world.joinPartner();
    const model = (await getModel(world.store, MODEL))!;
    const buyer = await world.buyer("buyer", 10_000_000);
    const asked = estPromptTokens({ messages: [{ role: "user", content: "hi" }] });
    const price = priceForModel(model, asked, usualTokens("from the partner"));
    expect(price).toBeGreaterThan(0);
    let spent = 0;
    let stops = 0;
    for (const reply of world.shuffled(["stalls", "silent", "uncounted", "signal"] as const)) {
      world.partner.reply = reply === "signal" ? "stalls" : reply;
      const leaving = new AbortController();
      const res = await world.ask(buyer.key, { stream: true }, leaving.signal);
      expect(res.status).toBe(200);
      if (reply === "uncounted") await res.text();
      else {
        const reader = res.body!.getReader();
        if (reply !== "silent") expect(new TextDecoder().decode((await reader.read()).value)).toContain("from the partner");
        if (reply === "signal") leaving.abort();
        else await reader.cancel();
        stops += 1;
      }
      if (reply !== "silent") spent += price;
      await expect.poll(() => world.held(buyer.id)).toBe(0);
      expect(await buyerBalance(world.store, buyer.id), reply).toBe(10_000_000 - spent);
      expect(world.partner.stopped ?? 0, reply).toBe(stops);
    }
    world.now += 60 * 60_000;
    await expireStale(world.store, world.now);
    expect(await buyerBalance(world.store, buyer.id)).toBe(10_000_000 - spent);
    const settlements = await world.store.listFederationSettlements();
    expect(settlements).toHaveLength(3);
    expect(settlements.reduce((sum, row) => sum + row.gross_microusd, 0)).toBe(spent);
  });

  scenario("turns away a buyer who cannot cover the hold without asking the partner", async (world) => {
    await world.joinPartner();
    const buyer = await world.buyer("buyer", world.random() < 0.5 ? 0 : 1);
    expect((await world.ask(buyer.key)).status).not.toBe(200);
    expect(world.partner.asked).toHaveLength(0);
    expect(await buyerBalance(world.store, buyer.id)).toBeGreaterThanOrEqual(0);
  });
});
