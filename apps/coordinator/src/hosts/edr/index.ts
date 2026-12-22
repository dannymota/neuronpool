import type { EdrProvider } from "@neuronpool/shared";
import { createDefenderAdapter } from "./defender";
import { createFalconAdapter } from "./falcon";
import { createSentineloneAdapter } from "./sentinelone";
import type { EdrAdapter } from "./types";

const ADAPTERS: Partial<Record<EdrProvider, () => EdrAdapter>> = {
  falcon: createFalconAdapter,
  defender: createDefenderAdapter,
  sentinelone: createSentineloneAdapter,
};

export function adapterFor(provider: EdrProvider): EdrAdapter | null {
  const factory = ADAPTERS[provider];
  return factory ? factory() : null;
}

export { createDefenderAdapter } from "./defender";
export { createFalconAdapter } from "./falcon";
export { createSentineloneAdapter } from "./sentinelone";
export { defaultEdrHttpClient } from "./http";
export * from "./types";
