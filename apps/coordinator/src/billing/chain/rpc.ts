import { keccak_256 } from "@noble/hashes/sha3.js";
import { toHex } from "../../crypto";

export type ReceiptsRpc = {
  store(rootHex: string, day: number): Promise<{ txHash: string }>;
};

export type TransferOutcome = "paid" | "failed" | "pending";

export type UsdcRpc = {
  transfer(to: string, amountAtomic: number): Promise<{ txHash: string }>;
  blockNumber(): Promise<number>;
  outcome(txHash: string, to: string, amountAtomic: number): Promise<TransferOutcome>;
  findTransfer(fromBlock: number, to: string, amountAtomic: number): Promise<string | null>;
};

export class RpcRefused extends Error {}

const RPC_WAIT_MS = 15_000;

function selector(signature: string): string {
  return toHex(keccak_256(new TextEncoder().encode(signature))).slice(0, 8);
}

function padHex(hex: string, bytes = 32): string {
  const clean = hex.replace(/^0x/i, "").toLowerCase();
  return clean.padStart(bytes * 2, "0");
}

export function encodeStoreCall(rootHex: string, day: number): string {
  return `0x${selector("store(bytes32,uint256)")}${padHex(rootHex)}${padHex(day.toString(16))}`;
}

export function encodeTransferCall(to: string, amountAtomic: number): string {
  const addr = padHex(to.replace(/^0x/i, ""), 32);
  const amt = padHex(BigInt(amountAtomic).toString(16));
  return `0x${selector("transfer(address,uint256)")}${addr}${amt}`;
}

const TRANSFER_TOPIC = `0x${toHex(keccak_256(new TextEncoder().encode("Transfer(address,address,uint256)")))}`;

export function jsonRpcReceipts(opts: {
  url: string;
  to: string;
  from?: string;
  fetch?: typeof fetch;
}): ReceiptsRpc {
  return {
    async store(rootHex, day) {
      return ethSend(opts, encodeStoreCall(rootHex, day), opts.to);
    },
  };
}

export function jsonRpcUsdc(opts: {
  url: string;
  token: string;
  from?: string;
  fetch?: typeof fetch;
}): UsdcRpc {
  const token = opts.token.trim().toLowerCase();
  return {
    async transfer(to, amountAtomic) {
      return ethSend(opts, encodeTransferCall(to, amountAtomic), opts.token);
    },
    async blockNumber() {
      const block = Number.parseInt(String(await ethCall(opts, "eth_blockNumber", [])), 16);
      if (!Number.isSafeInteger(block) || block < 0) throw new Error("rpc_failed");
      return block;
    },
    async outcome(txHash, to, amountAtomic) {
      const receipt = (await ethCall(opts, "eth_getTransactionReceipt", [txHash])) as Receipt | null;
      if (!receipt || typeof receipt !== "object") return "pending";
      if (receipt.status === "0x0") return "failed";
      if (receipt.status !== "0x1") return "pending";
      return transferred(receipt.logs ?? [], token, to) >= BigInt(amountAtomic) ? "paid" : "pending";
    },
    async findTransfer(fromBlock, to, amountAtomic) {
      const logs = await ethCall(opts, "eth_getLogs", [
        { address: opts.token, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: "latest", topics: [TRANSFER_TOPIC, opts.from ? paddedAddress(opts.from) : null, paddedAddress(to)] },
      ]);
      if (!Array.isArray(logs)) throw new Error("rpc_failed");
      const match = (logs as TransferLog[]).find((log) => logAmount(log) === BigInt(amountAtomic) && typeof log.transactionHash === "string");
      return match?.transactionHash ?? null;
    },
  };
}

type TransferLog = { address?: string; topics?: string[]; data?: string; transactionHash?: string };
type Receipt = { status?: string; logs?: TransferLog[] };

function paddedAddress(address: string): string {
  return `0x${padHex(address.replace(/^0x/i, ""))}`;
}

function logAmount(log: TransferLog): bigint {
  try {
    return BigInt(log.data && log.data !== "0x" ? log.data : "0x0");
  } catch {
    return 0n;
  }
}

function transferred(logs: TransferLog[], token: string, to: string): bigint {
  const wanted = paddedAddress(to);
  let total = 0n;
  for (const log of logs) {
    if ((log.address ?? "").toLowerCase() !== token) continue;
    const topics = (log.topics ?? []).map((topic) => topic.toLowerCase());
    if (topics[0] === TRANSFER_TOPIC && topics[2] === wanted) total += logAmount(log);
  }
  return total;
}

async function ethCall(opts: { url: string; fetch?: typeof fetch }, method: string, params: unknown[]): Promise<unknown> {
  const res = await (opts.fetch ?? fetch)(opts.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_WAIT_MS),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new RpcRefused(body.error.message ?? "rpc_refused");
  if (body.result === undefined) throw new Error("rpc_failed");
  return body.result;
}

async function ethSend(
  opts: { url: string; from?: string; fetch?: typeof fetch },
  data: string,
  to: string,
): Promise<{ txHash: string }> {
  const result = await ethCall(opts, "eth_sendTransaction", [{ to, from: opts.from, data }]);
  if (typeof result !== "string" || result.length === 0) throw new Error("rpc_failed");
  return { txHash: result };
}

export function isEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value.trim());
}

export async function erc20TransferredTo(opts: {
  url: string;
  token: string;
  destination: string;
  txHash: string;
  fetch?: typeof fetch;
}): Promise<bigint | null> {
  const fetchFn = opts.fetch ?? fetch;
  const res = await fetchFn(opts.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [opts.txHash] }),
  });
  const body = (await res.json()) as {
    result?: { status?: string; logs?: Array<{ address?: string; topics?: string[]; data?: string }> } | null;
  };
  const receipt = body.result;
  if (!receipt || receipt.status !== "0x1") return null;
  return transferred(receipt.logs ?? [], opts.token.trim().toLowerCase(), opts.destination);
}
