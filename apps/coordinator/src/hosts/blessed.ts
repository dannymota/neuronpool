import { buildAttestationMessage, fromB64 } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { NeuronpoolStore } from "../storage/store";
import type { BlessedBuild, ReleaseManifest, TrustLevel } from "../types";

export type ReleaseBuildEntry = {
  platform: string;
  sha256: string;
  rekor_uuid?: string | null;
};

export type ReleaseManifestPayload = {
  version: string;
  builds?: ReleaseBuildEntry[];
  revoke?: string[];
  min_agent_version?: string;
};

export type IngestManifestResult =
  | { ok: true; version: string; blessed: number; revoked: number }
  | { ok: false; error: "release_key_unconfigured"; status: 503 }
  | { ok: false; error: "invalid_signature" | "invalid_manifest"; status: 400 };

export const DEV_BUILD = "dev";

export function verifyEd25519(pubkeyB64: string, message: Uint8Array, signatureB64: string): boolean {
  try {
    return ed25519.verify(fromB64(signatureB64), message, fromB64(pubkeyB64));
  } catch {
    return false;
  }
}

export function parseManifest(manifest: string): ReleaseManifestPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.version !== "string" || obj.version.trim() === "") return null;

  const builds: ReleaseBuildEntry[] = [];
  if (obj.builds !== undefined) {
    if (!Array.isArray(obj.builds)) return null;
    for (const raw of obj.builds) {
      if (!raw || typeof raw !== "object") return null;
      const b = raw as Record<string, unknown>;
      if (typeof b.platform !== "string" || typeof b.sha256 !== "string") return null;
      if (b.platform.trim() === "" || b.sha256.trim() === "") return null;
      builds.push({
        platform: b.platform,
        sha256: b.sha256,
        rekor_uuid: typeof b.rekor_uuid === "string" ? b.rekor_uuid : null,
      });
    }
  }

  const revoke: string[] = [];
  if (obj.revoke !== undefined) {
    if (!Array.isArray(obj.revoke)) return null;
    for (const r of obj.revoke) {
      if (typeof r !== "string" || r.trim() === "") return null;
      revoke.push(r);
    }
  }

  const payload: ReleaseManifestPayload = { version: obj.version, builds, revoke };
  if (typeof obj.min_agent_version === "string") payload.min_agent_version = obj.min_agent_version;
  return payload;
}

export async function ingestManifest(
  store: NeuronpoolStore,
  manifest: string,
  signatureB64: string,
  releasePubkeyB64: string | undefined | null,
  now: number,
): Promise<IngestManifestResult> {
  const pubkey = releasePubkeyB64?.trim();
  if (!pubkey) return { ok: false, error: "release_key_unconfigured", status: 503 };

  const message = new TextEncoder().encode(manifest);
  if (!verifyEd25519(pubkey, message, signatureB64)) {
    return { ok: false, error: "invalid_signature", status: 400 };
  }

  const payload = parseManifest(manifest);
  if (!payload) return { ok: false, error: "invalid_manifest", status: 400 };

  for (const build of payload.builds ?? []) {
    await store.upsertBlessedBuild({
      sha256: build.sha256,
      version: payload.version,
      platform: build.platform,
      rekor_uuid: build.rekor_uuid ?? null,
      released_at: now,
      revoked_at: null,
    });
  }
  let revoked = 0;
  for (const sha256 of payload.revoke ?? []) {
    if (await store.revokeBlessedBuild(sha256, now)) revoked++;
  }

  await store.recordReleaseManifest({
    version: payload.version,
    manifest_json: manifest,
    signature: signatureB64,
    ingested_at: now,
  });

  return { ok: true, version: payload.version, blessed: payload.builds?.length ?? 0, revoked };
}

export type TrustInput = {
  buildHash?: string | null;
  nonce?: string | null;
  signature?: string | null;
  signPubkey?: string | null;
};

export async function evaluateTrust(store: NeuronpoolStore, input: TrustInput): Promise<TrustLevel> {
  const buildHash = input.buildHash?.trim();
  if (!buildHash || buildHash === DEV_BUILD) return "none";

  const build: BlessedBuild | null = await store.getBlessedBuild(buildHash);
  if (!build || build.revoked_at != null) return "none";

  const nonce = input.nonce ?? "";
  const signature = input.signature;
  const signPubkey = input.signPubkey;
  if (!signature || !signPubkey) return "none";

  const message = buildAttestationMessage(nonce, buildHash);
  return verifyEd25519(signPubkey, message, signature) ? "software" : "none";
}

export function publicBlessedBuild(b: BlessedBuild) {
  return {
    sha256: b.sha256,
    version: b.version,
    platform: b.platform,
    rekor_uuid: b.rekor_uuid,
    released_at: b.released_at,
    revoked_at: b.revoked_at,
  };
}

export function publicReleaseManifest(m: ReleaseManifest) {
  return { version: m.version, signature: m.signature, ingested_at: m.ingested_at };
}

export function rekorSearchUrl(uuid: string): string {
  return `https://search.sigstore.dev/?uuid=${encodeURIComponent(uuid)}`;
}

export function rekorApiUrl(uuid: string, rekorBase = "https://rekor.sigstore.dev"): string {
  return `${rekorBase.replace(/\/+$/, "")}/api/v1/log/entries/${encodeURIComponent(uuid)}`;
}

export type RekorEntry = {
  uuid: string;
  logIndex: number | null;
  integratedTime: number | null;
  sha256: string | null;
};

export type RekorClient = {
  getEntry(uuid: string): Promise<RekorEntry | null>;
};

export type RekorVerification =
  | { status: "unrecorded" }
  | { status: "recorded"; uuid: string; url: string }
  | { status: "verified"; uuid: string; url: string; log_index: number | null; integrated_time: number | null }
  | { status: "mismatch"; uuid: string; url: string; recorded_sha256: string; entry_sha256: string | null }
  | { status: "not_found"; uuid: string; url: string }
  | { status: "unavailable"; uuid: string; url: string };

export async function verifyRekor(
  build: BlessedBuild,
  client: RekorClient | null | undefined,
): Promise<RekorVerification> {
  const uuid = build.rekor_uuid?.trim();
  if (!uuid) return { status: "unrecorded" };
  const url = rekorSearchUrl(uuid);
  if (!client) return { status: "recorded", uuid, url };

  let entry: RekorEntry | null;
  try {
    entry = await client.getEntry(uuid);
  } catch {
    return { status: "unavailable", uuid, url };
  }
  if (!entry) return { status: "not_found", uuid, url };
  if (!entry.sha256) return { status: "unavailable", uuid, url };
  if (entry.sha256.toLowerCase() !== build.sha256.toLowerCase()) {
    return { status: "mismatch", uuid, url, recorded_sha256: build.sha256, entry_sha256: entry.sha256 };
  }
  return { status: "verified", uuid, url, log_index: entry.logIndex, integrated_time: entry.integratedTime };
}

export function parseRekorEntry(uuid: string, raw: unknown): RekorEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const logIndex = typeof obj.logIndex === "number" ? obj.logIndex : null;
  const integratedTime = typeof obj.integratedTime === "number" ? obj.integratedTime : null;

  let sha256: string | null = null;
  if (typeof obj.body === "string") {
    try {
      const decoded = JSON.parse(new TextDecoder().decode(fromB64(obj.body))) as Record<string, unknown>;
      const spec = (decoded.spec ?? {}) as Record<string, unknown>;
      const data = (spec.data ?? {}) as Record<string, unknown>;
      const hash = (data.hash ?? {}) as Record<string, unknown>;
      if (typeof hash.value === "string" && hash.value.trim() !== "") sha256 = hash.value.trim();
    } catch {
      sha256 = null;
    }
  }
  return { uuid, logIndex, integratedTime, sha256 };
}

export function defaultRekorClient(
  fetchImpl: typeof fetch = fetch,
  rekorBase = "https://rekor.sigstore.dev",
  timeoutMs = 5_000,
): RekorClient {
  return {
    async getEntry(uuid: string): Promise<RekorEntry | null> {
      const res = await fetchImpl(rekorApiUrl(uuid, rekorBase), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`rekor responded ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      const raw = body[uuid] ?? Object.values(body)[0];
      return parseRekorEntry(uuid, raw);
    },
  };
}

export const ROLLOUT_STAGES: ReadonlyArray<{ after_ms: number; percent: number }> = [
  { after_ms: 0, percent: 5 },
  { after_ms: 24 * 60 * 60 * 1000, percent: 50 },
  { after_ms: 48 * 60 * 60 * 1000, percent: 100 },
];

export function rolloutPercent(
  ageMs: number,
  stages: ReadonlyArray<{ after_ms: number; percent: number }> = ROLLOUT_STAGES,
): number {
  let percent = 0;
  for (const stage of stages) {
    if (ageMs >= stage.after_ms) percent = stage.percent;
  }
  return percent;
}

export function hostCohortBucket(hostId: string, version: string): number {
  let hash = 0x811c9dc5;
  const input = `${hostId}:${version}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

export function hostInRolloutCohort(hostId: string, version: string, percent: number): boolean {
  if (percent >= 100) return true;
  if (percent <= 0) return false;
  return hostCohortBucket(hostId, version) < percent;
}

export function latestBlessedBuildForPlatform(builds: BlessedBuild[], platform: string): BlessedBuild | null {
  return builds.find((b) => b.platform === platform && b.revoked_at == null) ?? null;
}

export function releaseAssetUrl(version: string, platform: string, repo = "dannymota/neuronpool"): string {
  const ext = platform.startsWith("windows") ? ".exe" : "";
  return `https://github.com/${repo}/releases/download/v${version}/neuronpool-${platform}${ext}`;
}

export function fingerprintIn(text: string): string | null {
  return /(?:^|[^0-9a-f])([0-9a-f]{64})(?![0-9a-f])/i.exec(text)?.[1]?.toLowerCase() ?? null;
}
