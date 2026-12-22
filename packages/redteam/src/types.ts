import type { MemoryNeuronpoolStore } from "../../../apps/coordinator/src/storage/memory-store";
import type { Bindings } from "../../../apps/coordinator/src/types";
import type { RateLimitBindings } from "../../../apps/coordinator/src/rate-limit";
import type { MockHost } from "./mock-host";
import type { Rng } from "./rng";

export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;

export type ScenarioStatus = "pass" | "fail";

export type ScenarioResult = {
  name: string;
  status: ScenarioStatus;
  detail: string;
  durationMs: number;
  seed: number;
};

export type RedteamReport = {
  seed: number;
  ok: boolean;
  passed: number;
  failed: number;
  results: ScenarioResult[];
};

export type Mutation = {
  headers?: Record<string, string>;
  body?: unknown;
  delayMs?: number;
};

export type AttackOutcome = {
  broke: boolean;
  detail: string;
  evidence?: Record<string, unknown>;
};

export type AttackContext = {
  fetch: Fetcher;
  store: MemoryNeuronpoolStore;
  env: Bindings;
  now: () => number;
  rng: Rng;
  apiKey: string;
  hostToken: string;
  hostId: string;
  accountId: string;
  cookie: string;
  ownerCookie: string;
  hostB: { token: string; id: string };
  sign: { priv: Uint8Array; pub: string };
  mockHost: MockHost;
  mockHostB: MockHost;
  sealPriv?: Uint8Array;
  poolId?: string;
};

export type Scenario = {
  name: string;
  rateLimits?: RateLimitBindings;
  setup: (ctx: AttackContext) => Promise<void> | void;
  attack: (ctx: AttackContext, mutation?: Mutation) => Promise<AttackOutcome>;
  expect: (outcome: AttackOutcome) => { ok: boolean; detail: string };
};
