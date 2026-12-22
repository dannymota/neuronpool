import { fromHex, toHex } from "../../crypto";
import { isAirGapped, type AirGapEnv } from "../../env";
import type { App, AppDeps } from "../../http";
import type { NeuronpoolStore } from "../../storage/store";
import type { Bindings, ChainReceiptDay, ChainReceiptLeaf } from "../../types";
import {
  buildMerkle,
  merkleProof,
  receiptDayBounds,
  receiptDayId,
  receiptDayNumber,
  receiptLeafHash,
} from "./merkle";
import { jsonRpcReceipts, type ReceiptsRpc } from "./rpc";

export const RECEIPTS_A_PART = 2_048;
const DAY_MS = 24 * 60 * 60 * 1000;
const LONGEST_RUN_MS = 20_000;
const DAYS_CAUGHT_UP = 7;

export type DailyReceiptsDeps = {
  store: NeuronpoolStore;
  now: number;
  rpc?: ReceiptsRpc;
  env?: AirGapEnv & Partial<Pick<Bindings, "CHAIN_RPC_URL" | "CHAIN_RECEIPTS_ADDRESS" | "CHAIN_FROM_ADDRESS">>;
  fetch?: typeof fetch;
  longestMs?: number;
};

export type DailyReceiptsResult = {
  day: string;
  posted: boolean;
  skipped: boolean;
  leaf_count: number;
  root: string | null;
  tx_hash: string | null;
};

function resolveRpc(deps: DailyReceiptsDeps): ReceiptsRpc | null {
  if (deps.rpc) return deps.rpc;
  if (isAirGapped(deps.env)) return null;
  const url = deps.env?.CHAIN_RPC_URL?.trim();
  const to = deps.env?.CHAIN_RECEIPTS_ADDRESS?.trim();
  if (url && to) {
    return jsonRpcReceipts({
      url,
      to,
      from: deps.env?.CHAIN_FROM_ADDRESS,
      fetch: deps.fetch,
    });
  }
  return null;
}

type DayTree = { row: ChainReceiptDay; finished: boolean };

async function treeOfDay({ store, now, longestMs }: DailyReceiptsDeps, day: string): Promise<DayTree | null> {
  const until = Date.now() + (longestMs ?? LONGEST_RUN_MS);
  const held = await store.getReceiptDay(day);
  if (held && held.root !== "") return { row: held, finished: false };
  const { from, to } = receiptDayBounds(day);
  const parts = held ? await store.listReceiptParts(day) : [];
  let claimed = held !== null;
  for (;;) {
    const last = parts.at(-1);
    const answers = await store.listReceiptAnswers(from, to, last ? { at: last.last_at, id: last.last_id } : { at: 0, id: "" }, RECEIPTS_A_PART);
    if (!claimed) {
      if (answers.length === 0 || !(await store.claimReceiptDay({ day, root: "", tx_hash: null, leaf_count: 0, created_at: now }))) return null;
      claimed = true;
    }
    if (answers.length > 0) {
      const leaves = answers.map((answer) => receiptLeafHash(answer.id, answer.commitment ?? "", answer.gross_microusd ?? 0));
      const end = answers.at(-1)!;
      const part = { day, part: parts.length, root: toHex(buildMerkle(leaves).root), leaf_count: answers.length, last_at: end.created_at, last_id: end.id };
      const rows = answers.map((answer, at): ChainReceiptLeaf => ({
        job_id: answer.id,
        day,
        leaf_hash: toHex(leaves[at]!),
        leaf_index: part.part * RECEIPTS_A_PART + at,
        commitment: answer.commitment ?? "",
        settle_amount: answer.gross_microusd ?? 0,
      }));
      if (!(await store.addReceiptPart(part, rows))) return null;
      parts.push(part);
    }
    if (answers.length < RECEIPTS_A_PART) break;
    if (Date.now() >= until) return null;
  }
  const row = await store.finishReceiptDay(day, toHex(treeOfParts(parts).root), parts.reduce((sum, part) => sum + part.leaf_count, 0));
  return row ? { row, finished: true } : null;
}

const treeOfParts = (parts: ReadonlyArray<{ root: string }>) => buildMerkle(parts.map((part) => fromHex(part.root)));

export async function runDailyReceipts(deps: DailyReceiptsDeps): Promise<DailyReceiptsResult> {
  const posts = resolveRpc(deps) !== null;
  let failure: { reason: unknown } | null = null;
  for (let back = DAYS_CAUGHT_UP; back > 0; back--) {
    const day = receiptDayId(deps.now - back * DAY_MS);
    const held = await deps.store.getReceiptDay(day);
    if (held && held.root !== "" && (held.tx_hash || !posts)) continue;
    try {
      await postDay(deps, day);
    } catch (reason) {
      failure ??= { reason };
    }
  }
  const today = await postDay(deps, receiptDayId(deps.now));
  if (failure) throw failure.reason;
  return today;
}

async function postDay(deps: DailyReceiptsDeps, day: string): Promise<DailyReceiptsResult> {
  const tree = await treeOfDay(deps, day);
  if (!tree) return { day, posted: false, skipped: true, leaf_count: 0, root: null, tx_hash: null };
  const { row, finished } = tree;
  const rpc = row.tx_hash ? null : resolveRpc(deps);
  const txHash = rpc ? (await rpc.store(`0x${row.root}`, receiptDayNumber(day))).txHash : row.tx_hash;
  if (rpc && txHash) await deps.store.setReceiptDayTxHash(day, txHash);
  const posted = finished || rpc !== null;
  return { day, posted, skipped: !posted, leaf_count: row.leaf_count, root: row.root, tx_hash: txHash };
}

export async function jobReceiptProof(
  store: NeuronpoolStore,
  jobId: string,
): Promise<{
  job_id: string;
  day: string;
  leaf_hash: string;
  leaf_index: number;
  proof: ReturnType<typeof merkleProof>;
  root: string;
  tx_hash: string | null;
  commitment: string;
  settle_amount: number;
} | null> {
  const leaf = await store.getReceiptLeafByJob(jobId);
  if (!leaf) return null;
  const dayRow = await store.getReceiptDay(leaf.day);
  if (!dayRow || dayRow.root === "") return null;
  const parts = await store.listReceiptParts(leaf.day);
  const part = parts.length > 0 ? Math.floor(leaf.leaf_index / RECEIPTS_A_PART) : 0;
  const first = part * RECEIPTS_A_PART;
  const siblings = parts.length > 0 ? await store.listReceiptLeaves(leaf.day, first, first + RECEIPTS_A_PART) : await store.listReceiptLeaves(leaf.day);
  const tree = buildMerkle(siblings.map((s) => fromHex(s.leaf_hash)));
  const above = parts.length > 0 ? merkleProof(part, treeOfParts(parts).layers) : [];
  return {
    job_id: leaf.job_id,
    day: leaf.day,
    leaf_hash: leaf.leaf_hash,
    leaf_index: leaf.leaf_index,
    proof: [...merkleProof(leaf.leaf_index - first, tree.layers), ...above],
    root: dayRow.root,
    tx_hash: dayRow.tx_hash,
    commitment: leaf.commitment,
    settle_amount: leaf.settle_amount,
  };
}

export function registerReceiptProofRoutes(app: App, _deps: AppDeps) {
  app.get("/v1/jobs/:id/proof", async (c) => {
    const proof = await jobReceiptProof(c.get("store"), c.req.param("id"));
    if (!proof) return c.json({ error: "not_found" }, 404);
    return c.json(proof);
  });
}

export type { ChainReceiptDay, ChainReceiptLeaf };
