export const POOL_SPLIT_MODES = ["host_owner", "pro_rata_tokens"] as const;
export type PoolSplitMode = (typeof POOL_SPLIT_MODES)[number];
export const DEFAULT_POOL_SPLIT_MODE: PoolSplitMode = "host_owner";

export function isPoolSplitMode(value: unknown): value is PoolSplitMode {
  return typeof value === "string" && (POOL_SPLIT_MODES as readonly string[]).includes(value);
}

export function normalizePoolSplitMode(value: unknown): PoolSplitMode {
  return isPoolSplitMode(value) ? value : DEFAULT_POOL_SPLIT_MODE;
}
