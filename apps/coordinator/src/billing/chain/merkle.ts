import { sha256 } from "@noble/hashes/sha2.js";
import { fromHex, toHex } from "../../crypto";

const enc = new TextEncoder();

export type MerkleProofStep = {
  sibling: string;
  position: "left" | "right";
};

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function receiptLeafHash(jobId: string, commitment: string, settleAmount: number): Uint8Array {
  return sha256(concatBytes([enc.encode(jobId), enc.encode(commitment), enc.encode(String(settleAmount))]));
}

export function receiptLeafHex(jobId: string, commitment: string, settleAmount: number): string {
  return toHex(receiptLeafHash(jobId, commitment, settleAmount));
}

export function merkleParent(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(concatBytes([left, right]));
}

export function buildMerkle(leaves: Uint8Array[]): { root: Uint8Array; layers: Uint8Array[][] } {
  if (leaves.length === 0) {
    const empty = sha256(new Uint8Array(0));
    return { root: empty, layers: [[empty]] };
  }
  let layer = leaves.slice();
  const layers = [layer];
  while (layer.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i]!;
      const right = layer[i + 1] ?? left;
      next.push(merkleParent(left, right));
    }
    layer = next;
    layers.push(layer);
  }
  return { root: layer[0]!, layers };
}

export function merkleProof(index: number, layers: Uint8Array[][]): MerkleProofStep[] {
  const proof: MerkleProofStep[] = [];
  let i = index;
  for (let depth = 0; depth < layers.length - 1; depth++) {
    const layer = layers[depth]!;
    const isRight = i % 2 === 1;
    const pair = isRight ? i - 1 : i + 1;
    const sibling = layer[pair] ?? layer[i]!;
    proof.push({ sibling: toHex(sibling), position: isRight ? "left" : "right" });
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyMerkleProof(leafHex: string, proof: MerkleProofStep[], rootHex: string): boolean {
  let acc = fromHex(leafHex);
  for (const step of proof) {
    const sib = fromHex(step.sibling);
    acc = step.position === "left" ? merkleParent(sib, acc) : merkleParent(acc, sib);
  }
  return toHex(acc) === rootHex;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function receiptDayId(now: number): string {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return new Date(today - DAY_MS).toISOString().slice(0, 10);
}

export function receiptDayBounds(day: string): { from: number; to: number } {
  const from = Date.parse(`${day}T00:00:00.000Z`);
  return { from, to: from + DAY_MS };
}

export function receiptDayNumber(day: string): number {
  return Number(day.replace(/-/g, ""));
}
