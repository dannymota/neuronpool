import { type TrustLevel, trustMeets } from "@neuronpool/shared";
import { verifyAppleAttestation } from "./attest/apple";
import { verifyNvidiaToken } from "./attest/nvidia";
import { verifyTpmQuote } from "./attest/tpm";

export type HardwareAttestSource = "apple" | "tpm" | "nvidia";

export type HardwareTrustRecommendation = {
  recommended: TrustLevel;
  granted: false;
  reason: string;
  source: HardwareAttestSource | null;
};

export type HardwareTrustInput = {
  baseTier: TrustLevel;
  nonce: string;
  now?: number;
  apple?: unknown;
  tpm?: unknown;
  nvidia?: string | null;
};

export function recommendHardwareTrust(input: HardwareTrustInput): HardwareTrustRecommendation {
  if (!trustMeets(input.baseTier, "software")) {
    return { recommended: input.baseTier, granted: false, reason: "base_too_low", source: null };
  }

  if (input.apple != null) {
    const apple = verifyAppleAttestation(input.apple, input.nonce, input.now);
    if (apple.ok) {
      return { recommended: "hardware", granted: false, reason: apple.reason, source: "apple" };
    }
    return { recommended: input.baseTier, granted: false, reason: apple.reason, source: "apple" };
  }

  if (input.tpm != null) {
    const tpm = verifyTpmQuote(input.tpm, input.nonce);
    if (tpm.ok) {
      return { recommended: "hardware", granted: false, reason: tpm.reason, source: "tpm" };
    }
    return { recommended: input.baseTier, granted: false, reason: tpm.reason, source: "tpm" };
  }

  if (input.nvidia) {
    const nowSec = input.now != null ? Math.floor(input.now / 1000) : undefined;
    const gpu = verifyNvidiaToken(input.nvidia, { nowSec });
    if (gpu.ok) {
      return { recommended: "hardware", granted: false, reason: gpu.reason, source: "nvidia" };
    }
    return { recommended: input.baseTier, granted: false, reason: gpu.reason, source: "nvidia" };
  }

  return { recommended: input.baseTier, granted: false, reason: "no_attestation", source: null };
}
