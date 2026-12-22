export function deriveReleaseKeypair(seedB64: string): { seed: Uint8Array; publicKeyB64: string };
export function signManifest(
  seedB64: string,
  manifest: string | Uint8Array,
): { publicKeyB64: string; signatureB64: string };
