import { describe, expect, it } from "vitest";
import { getModel, type CatalogModel } from "../catalog";
import { modeForModel, resolveRoute } from "../jobs/routing";
import { json, makeApp, seeded, signup } from "../test-helpers";
import type { PoolRoutingMode } from "../types";
import { EMBEDDING_DIMENSIONS_MAX, embeddingShape, shapeEmbeddings, toEmbeddingsResponse } from "./legacy";

const NOW = Date.UTC(2026, 11, 20, 12);
const PAID = "nomic-embed-text";
const OPEN = "nomic-ai/nomic-embed-text-v1.5";

describe("where a question goes when the asker holds the model", () => {
  it.each([301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312])("uses the asker's own computer first, for open and paid models alike (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env, store } = makeApp({ now: () => NOW });
    const asker = await signup(app, env, `asker${seed}@example.com`);
    const friend = await signup(app, env, `friend${seed}@example.com`);
    const post = async <T>(cookie: string, path: string, body: unknown) =>
      json<T>(await app.request(path, { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env));
    const computer = async (cookie: string, models: string[], poolId?: string) => {
      const { token } = await post<{ token: string }>(cookie, "/v1/host-tokens", {});
      const res = await app.request("/v1/host/register", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp", models, pool_id: poolId }) }, env);
      expect(res.status).toBe(200);
    };

    const paid = (await getModel(store, PAID))!;
    const model: CatalogModel = random() < 0.5 ? paid : { ...paid, id: OPEN, visibility: "open" };
    const open = model.id === OPEN;
    const ownHolds = random() < 0.5;
    const inPool = random() < 0.5;
    const poolHolds = inPool && random() < 0.5;
    const header = [undefined, "public", "self", "pool", " Public ", "nonsense"][Math.floor(random() * 6)];

    if (ownHolds) await computer(asker.cookie, [model.id]);
    else if (random() < 0.5) await computer(asker.cookie, ["some/other-model"]);
    let poolId: string | null = null;
    if (inPool) {
      poolId = (await post<{ pool: { id: string } }>(asker.cookie, "/v1/pools", { name: `Pool ${seed}` })).pool.id;
      if (poolHolds) {
        const invite = (await post<{ invite: { code: string } }>(asker.cookie, `/v1/pools/${poolId}/invites`, {})).invite.code;
        await post(friend.cookie, "/v1/pools/join", { code: invite });
        await computer(friend.cookie, [model.id], poolId);
      }
    } else await computer(friend.cookie, [model.id]);

    const key = { pool_id: random() < 0.5 ? poolId : null, org_id: random() < 0.2 ? "org-1" : null };
    const minTrust = random() < 0.2 ? "hardware" : undefined;
    const start = resolveRoute(header, key);
    const went = await modeForModel(store, start, { id: asker.body.account.id }, key, model, NOW, { route: header, minTrust });

    let expected: PoolRoutingMode;
    if (start === "self" || start === "pool") expected = start;
    else if (!open && (start !== "public" || key.org_id || minTrust || header?.trim().toLowerCase() === "public")) expected = start;
    else if (start === "prefer-pool" && poolHolds) expected = "pool";
    else if (ownHolds) expected = "self";
    else expected = open ? "pool" : start;
    expect(went, JSON.stringify({ open, ownHolds, inPool, poolHolds, header, start })).toBe(expected);
    if (ownHolds && header === undefined && !key.org_id && !minTrust && start === "public") expect(went).toBe("self");
  });
});

describe("the shape of an embeddings answer", () => {
  it.each([321, 322, 323, 324, 325, 326, 327, 328])("shortens, renormalizes and encodes exactly what was asked (seed %i)", (seed) => {
    const random = seeded(seed);
    const size = 8 + Math.floor(random() * 1500);
    const rows = Array.from({ length: 1 + Math.floor(random() * 5) }, (_, index) => {
      const raw = Array.from({ length: size }, () => random() * 2 - 1);
      const length = Math.hypot(...raw);
      return { embedding: raw.map((value) => value / length), index };
    });
    const answer = toEmbeddingsResponse({ data: rows, usage: { prompt_tokens: 7 } }, "m");
    const dimensions = random() < 0.3 ? null : 1 + Math.floor(random() * (size + 40));
    const base64 = random() < 0.5;
    const shape = embeddingShape({ dimensions: dimensions ?? undefined, encoding_format: base64 ? "base64" : random() < 0.5 ? "float" : undefined });
    if ("error" in shape) throw new Error(shape.error);
    const shaped = shapeEmbeddings(answer, shape);
    if (dimensions !== null && dimensions > size) {
      expect(shaped).toEqual({ ok: false, makes: size });
      return;
    }
    if (!shaped.ok) throw new Error("refused");
    const data = shaped.answer.data as { embedding: number[] | string; index: number; object: string }[];
    expect(shaped.answer.usage).toEqual({ prompt_tokens: 7, total_tokens: 7 });
    expect(data.map((row) => row.index)).toEqual(rows.map((row) => row.index));
    data.forEach((row, at) => {
      const want = dimensions ?? size;
      const vector = typeof row.embedding === "string" ? [...new Float32Array(Uint8Array.from(atob(row.embedding), (char) => char.charCodeAt(0)).buffer)] : row.embedding;
      expect(typeof row.embedding === "string").toBe(base64);
      expect(vector.length).toBe(want);
      expect(Math.hypot(...vector)).toBeCloseTo(1, 4);
      const source = rows[at]!.embedding;
      const scale = vector[0]! / source[0]!;
      for (const probe of [0, Math.floor(want / 2), want - 1]) expect(vector[probe]!).toBeCloseTo(source[probe]! * scale, 4);
      expect(scale).toBeGreaterThanOrEqual(1 - 1e-4);
    });
  });

  it("refuses sizes and formats it cannot honor", () => {
    for (const dimensions of [0, -1, 1.5, "256", EMBEDDING_DIMENSIONS_MAX + 1, Number.NaN]) expect(embeddingShape({ dimensions })).toEqual({ error: "invalid_dimensions" });
    for (const format of ["hex", 1, "BASE64"]) expect(embeddingShape({ encoding_format: format })).toEqual({ error: "invalid_encoding_format" });
    expect(embeddingShape({})).toEqual({ dimensions: null, base64: false });
    expect(embeddingShape({ dimensions: null, encoding_format: null })).toEqual({ dimensions: null, base64: false });
  });
});
