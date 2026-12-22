import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { AGENT_VERSION, isPackaged } from "./build";
import type { HostConfig } from "./config";

declare const NEURONPOOL_RELEASE_PUBKEY: string | undefined;

export const RELEASE_PUBKEY = typeof NEURONPOOL_RELEASE_PUBKEY === "string" ? NEURONPOOL_RELEASE_PUBKEY : "";

export class CosignMissing extends Error {}

export const COSIGN_IDENTITY_REGEXP =
  "^https://github\\.com/dannymota/neuronpool/\\.github/workflows/release\\.yml@refs/tags/.*$";
export const COSIGN_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

export type ReleaseBuildEntry = {
  platform: string;
  sha256: string;
  rekor_uuid?: string | null;
};

export type ReleaseManifest = {
  version: string;
  builds: ReleaseBuildEntry[];
  revoke: string[];
  min_agent_version?: string;
};

function fromB64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value.trim(), "base64"));
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyManifestSignature(
  manifest: string,
  signatureB64: string,
  pubkeyB64: string,
): boolean {
  const pubkey = pubkeyB64?.trim();
  if (!pubkey || !signatureB64) return false;
  try {
    return ed25519.verify(fromB64(signatureB64), new TextEncoder().encode(manifest), fromB64(pubkey));
  } catch {
    return false;
  }
}

export function parseReleaseManifest(manifest: string): ReleaseManifest | null {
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

  const out: ReleaseManifest = { version: obj.version, builds, revoke };
  if (typeof obj.min_agent_version === "string") out.min_agent_version = obj.min_agent_version;
  return out;
}

export function buildForPlatform(manifest: ReleaseManifest, platform: string): ReleaseBuildEntry | null {
  return manifest.builds.find((b) => b.platform === platform) ?? null;
}

export type ReleaseCandidate = {
  version: string;
  platform: string;
  sha256: string;
  rekor_uuid: string | null;
  manifest: string;
  signature: string;
};

export type ReleaseAssets = {
  binary: Uint8Array;
  cosignSignature: string | null;
  cosignCertificate: string | null;
};

export type CosignVerifyInput = {
  artifact: Uint8Array;
  signature: string | null;
  certificate: string | null;
  identityRegexp: string;
  oidcIssuer: string;
};

export type CosignVerifier = {
  verifyBlob(input: CosignVerifyInput): Promise<boolean>;
};

export type RekorEntry = {
  uuid: string;
  logIndex: number | null;
  integratedTime: number | null;
  sha256: string | null;
};

export type RekorClient = {
  getEntry(uuid: string): Promise<RekorEntry | null>;
};

export type UpdateDeps = {
  cosign: CosignVerifier;
  rekor: RekorClient;
  releasePubkey?: string;
  cosignIdentityRegexp?: string;
  cosignOidcIssuer?: string;
};

export type VerifyFailure =
  | "sha256_mismatch"
  | "manifest_signature"
  | "manifest_platform_mismatch"
  | "revoked"
  | "cosign_identity"
  | "cosign_missing"
  | "rekor";

export type VerifyResult = { ok: true } | { ok: false; reason: VerifyFailure; detail?: string };

export async function verifyRelease(
  candidate: ReleaseCandidate,
  assets: ReleaseAssets,
  deps: UpdateDeps,
): Promise<VerifyResult> {
  const digest = sha256Hex(assets.binary);
  if (digest.toLowerCase() !== candidate.sha256.toLowerCase()) {
    return { ok: false, reason: "sha256_mismatch", detail: `${digest} != ${candidate.sha256}` };
  }

  const pubkey = deps.releasePubkey ?? RELEASE_PUBKEY;
  if (!verifyManifestSignature(candidate.manifest, candidate.signature, pubkey)) {
    return { ok: false, reason: "manifest_signature" };
  }
  const manifest = parseReleaseManifest(candidate.manifest);
  if (!manifest) return { ok: false, reason: "manifest_signature", detail: "unparseable_manifest" };
  const entry = buildForPlatform(manifest, candidate.platform);
  if (!entry || entry.sha256.toLowerCase() !== candidate.sha256.toLowerCase()) {
    return { ok: false, reason: "manifest_platform_mismatch" };
  }
  if (manifest.revoke.some((h) => h.toLowerCase() === candidate.sha256.toLowerCase())) {
    return { ok: false, reason: "revoked" };
  }

  let cosignOk = false;
  try {
    cosignOk = await deps.cosign.verifyBlob({
      artifact: assets.binary,
      signature: assets.cosignSignature,
      certificate: assets.cosignCertificate,
      identityRegexp: deps.cosignIdentityRegexp ?? COSIGN_IDENTITY_REGEXP,
      oidcIssuer: deps.cosignOidcIssuer ?? COSIGN_OIDC_ISSUER,
    });
  } catch (err) {
    if (err instanceof CosignMissing) return { ok: false, reason: "cosign_missing" };
    return { ok: false, reason: "cosign_identity", detail: err instanceof Error ? err.message : String(err) };
  }
  if (!cosignOk) return { ok: false, reason: "cosign_identity" };

  const uuid = candidate.rekor_uuid?.trim();
  if (!uuid) return { ok: false, reason: "rekor", detail: "unrecorded" };
  let rekorEntry: RekorEntry | null;
  try {
    rekorEntry = await deps.rekor.getEntry(uuid);
  } catch (err) {
    return { ok: false, reason: "rekor", detail: err instanceof Error ? err.message : String(err) };
  }
  if (!rekorEntry) return { ok: false, reason: "rekor", detail: "not_found" };
  if (!rekorEntry.sha256 || rekorEntry.sha256.toLowerCase() !== candidate.sha256.toLowerCase()) {
    return { ok: false, reason: "rekor", detail: "hash_mismatch" };
  }

  return { ok: true };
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

export function defaultCosignVerifier(
  run: (cmd: string, args: string[]) => { status: number | null; error?: Error } = (cmd, args) => {
    const res = spawnSync(cmd, args, { stdio: "ignore" });
    return { status: res.status, error: res.error };
  },
): CosignVerifier {
  return {
    async verifyBlob(input: CosignVerifyInput): Promise<boolean> {
      if (!input.signature || !input.certificate) return false;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cosign-"));
      try {
        const artifact = path.join(dir, "artifact");
        const sig = path.join(dir, "artifact.sig");
        const cert = path.join(dir, "artifact.pem");
        fs.writeFileSync(artifact, input.artifact);
        fs.writeFileSync(sig, input.signature);
        fs.writeFileSync(cert, input.certificate);
        const { status, error } = run("cosign", [
          "verify-blob",
          "--certificate",
          cert,
          "--signature",
          sig,
          "--certificate-identity-regexp",
          input.identityRegexp,
          "--certificate-oidc-issuer",
          input.oidcIssuer,
          artifact,
        ]);
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new CosignMissing("cosign is not installed");
        if (error) return false;
        return status === 0;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export type LatestRelease = {
  version: string;
  platform?: string;
  channel?: string;
  update_available?: boolean;
  sha256?: string;
  rekor_uuid?: string | null;
  url?: string;
  sig_url?: string;
  cert_url?: string;
  manifest?: string | null;
  signature?: string | null;
  rollout?: { percent: number; in_cohort: boolean };
};

export type UpdateConfig = {
  autoUpdate?: boolean;
  pinnedVersion?: string;
};

export type UpdatePlan =
  | {
      action: "update";
      version: string;
      candidate: ReleaseCandidate;
      url: string;
      sigUrl: string;
      certUrl: string;
    }
  | { action: "skip"; reason: "opt_out" | "pinned" | "up_to_date" | "not_in_cohort" | "no_payload"; version?: string };

export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function decideUpdate(
  currentVersion: string,
  latest: LatestRelease,
  config: UpdateConfig,
  opts: { onDemand?: boolean } = {},
): UpdatePlan {
  if (!opts.onDemand && config.autoUpdate === false) return { action: "skip", reason: "opt_out" };

  const pin = config.pinnedVersion?.trim();
  if (pin) {
    if (latest.version !== pin) return { action: "skip", reason: "pinned", version: latest.version };
    if (compareVersions(pin, currentVersion) === 0) return { action: "skip", reason: "up_to_date", version: pin };
  } else if (compareVersions(latest.version, currentVersion) <= 0) {
    return { action: "skip", reason: "up_to_date", version: latest.version };
  }

  if (latest.update_available === false) return { action: "skip", reason: "not_in_cohort", version: latest.version };

  if (
    !latest.platform ||
    !latest.sha256 ||
    !latest.manifest ||
    !latest.signature ||
    !latest.url ||
    !latest.sig_url ||
    !latest.cert_url
  ) {
    return { action: "skip", reason: "no_payload", version: latest.version };
  }

  const candidate: ReleaseCandidate = {
    version: latest.version,
    platform: latest.platform,
    sha256: latest.sha256,
    rekor_uuid: latest.rekor_uuid ?? null,
    manifest: latest.manifest,
    signature: latest.signature,
  };
  return { action: "update", version: latest.version, candidate, url: latest.url, sigUrl: latest.sig_url, certUrl: latest.cert_url };
}

export function releasePlatform(platform: string = process.platform, arch: string = process.arch): string {
  if (platform === "darwin") return "darwin-arm64";
  if (platform === "win32") return "windows-x64";
  return arch === "arm64" ? "linux-arm64" : "linux-x64";
}

export type UpdateIo = {
  fetch: typeof fetch;
  cosign: CosignVerifier;
  rekor: RekorClient;
  releasePubkey?: string;
  platform?: string;
  arch?: string;
  currentVersion?: string;
  packaged?: boolean;
  install: (bytes: Uint8Array) => Promise<void>;
  restart: () => Promise<void>;
};

export type UpdateOutcome =
  | { status: "updated"; version: string }
  | { status: "would_update"; version: string }
  | { status: "skipped"; reason: string; version?: string }
  | { status: "verify_failed"; version: string; reason: VerifyFailure; detail?: string }
  | { status: "no_release" }
  | { status: "cannot_update"; reason: "from_source" | "no_key" | "no_cosign"; version: string }
  | { status: "error"; message: string };

export async function fetchLatestRelease(cfg: HostConfig, io: UpdateIo): Promise<LatestRelease | null> {
  const platform = releasePlatform(io.platform, io.arch);
  const params = new URLSearchParams({ platform, channel: "stable" });
  if (cfg.hostId) params.set("host", cfg.hostId);
  const res = await io.fetch(`${cfg.apiUrl}/v1/releases/latest?${params.toString()}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`releases/latest ${res.status}`);
  return (await res.json()) as LatestRelease;
}

export async function downloadReleaseAssets(plan: Extract<UpdatePlan, { action: "update" }>, io: UpdateIo): Promise<ReleaseAssets> {
  const [binRes, sigRes, certRes] = await Promise.all([io.fetch(plan.url), io.fetch(plan.sigUrl), io.fetch(plan.certUrl)]);
  if (!binRes.ok) throw new Error(`download ${binRes.status}`);
  const binary = new Uint8Array(await binRes.arrayBuffer());
  const cosignSignature = sigRes.ok ? await sigRes.text() : null;
  const cosignCertificate = certRes.ok ? await certRes.text() : null;
  return { binary, cosignSignature, cosignCertificate };
}

export async function runUpdate(
  cfg: HostConfig & UpdateConfig,
  io: UpdateIo,
  opts: { onDemand?: boolean; check?: boolean } = {},
): Promise<UpdateOutcome> {
  let latest: LatestRelease | null;
  try {
    latest = await fetchLatestRelease(cfg, io);
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }
  if (!latest) return { status: "no_release" };

  const currentVersion = io.currentVersion ?? AGENT_VERSION;
  const plan = decideUpdate(currentVersion, latest, cfg, { onDemand: opts.onDemand });
  if (plan.action === "skip") return { status: "skipped", reason: plan.reason, version: plan.version };
  if (opts.check) return { status: "would_update", version: plan.version };
  if (io.packaged === false) return { status: "cannot_update", reason: "from_source", version: plan.version };
  if (!(io.releasePubkey ?? RELEASE_PUBKEY).trim()) return { status: "cannot_update", reason: "no_key", version: plan.version };

  let assets: ReleaseAssets;
  try {
    assets = await downloadReleaseAssets(plan, io);
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }

  const verified = await verifyRelease(plan.candidate, assets, {
    cosign: io.cosign,
    rekor: io.rekor,
    releasePubkey: io.releasePubkey,
  });
  if (!verified.ok && verified.reason === "cosign_missing") return { status: "cannot_update", reason: "no_cosign", version: plan.version };
  if (!verified.ok) return { status: "verify_failed", version: plan.version, reason: verified.reason, detail: verified.detail };

  try {
    await io.install(assets.binary);
    await io.restart();
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }
  return { status: "updated", version: plan.version };
}

export function defaultInstall(execPath: string = process.execPath, platform: string = process.platform): (bytes: Uint8Array) => Promise<void> {
  return async (bytes: Uint8Array) => {
    const dir = path.dirname(execPath);
    const staged = path.join(dir, "neuronpool.new");
    fs.writeFileSync(staged, bytes);
    fs.chmodSync(staged, 0o755);
    if (platform === "win32") {
      const old = path.join(dir, "neuronpool.old");
      try {
        fs.rmSync(old, { force: true });
      } catch {
      }
      fs.renameSync(execPath, old);
    }
    fs.renameSync(staged, execPath);
  };
}

export function defaultRestart(
  platform: string = process.platform,
  run: (cmd: string, args: string[]) => void = (cmd, args) => {
    spawnSync(cmd, args, { stdio: "ignore" });
  },
): () => Promise<void> {
  return async () => {
    try {
      if (platform === "darwin") {
        run("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? ""}/com.neuronpool.host`]);
      } else if (platform === "win32") {
        run("schtasks", ["/End", "/TN", "NeuronpoolHost"]);
        run("schtasks", ["/Run", "/TN", "NeuronpoolHost"]);
      } else {
        run("systemctl", ["--user", "restart", "neuronpool-host.service"]);
      }
    } catch {
    }
  };
}

export function defaultUpdateIo(overrides: Partial<UpdateIo> = {}): UpdateIo {
  return {
    fetch,
    cosign: defaultCosignVerifier(),
    rekor: defaultRekorClient(),
    releasePubkey: RELEASE_PUBKEY,
    packaged: isPackaged(),
    install: defaultInstall(),
    restart: defaultRestart(),
    ...overrides,
  };
}

export function defaultRekorClient(
  fetchImpl: typeof fetch = fetch,
  rekorBase = "https://rekor.sigstore.dev",
  timeoutMs = 5_000,
): RekorClient {
  return {
    async getEntry(uuid: string): Promise<RekorEntry | null> {
      const url = `${rekorBase.replace(/\/+$/, "")}/api/v1/log/entries/${encodeURIComponent(uuid)}`;
      const res = await fetchImpl(url, {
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
