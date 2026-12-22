import { x25519 } from "@noble/curves/ed25519.js";
import { answerOpener, b64, type SealedEnvelope } from "@neuronpool/shared";

type Opener = (sealed: SealedEnvelope) => string;
type CoordinatorChannel = { open: Opener; pub: string; earlier: Opener[] };
const coordinatorChannels = new Map<string, CoordinatorChannel>();

const EARLIER_KEYS = 4;

export function createCoordinatorChannel(jobId: string): string {
  const priv = x25519.utils.randomSecretKey();
  const pub = b64(x25519.getPublicKey(priv));
  const before = coordinatorChannels.get(jobId);
  coordinatorChannels.set(jobId, { open: answerOpener(priv), pub, earlier: before ? [before.open, ...before.earlier].slice(0, EARLIER_KEYS) : [] });
  return pub;
}

export function coordinatorKey(jobId: string): string {
  return coordinatorChannels.get(jobId)?.pub ?? createCoordinatorChannel(jobId);
}

export function hasCoordinatorChannel(jobId: string): boolean {
  return coordinatorChannels.has(jobId);
}

export function openWithCoordinatorChannel(jobId: string, sealed: SealedEnvelope): string | null {
  const channel = coordinatorChannels.get(jobId);
  if (!channel) return null;
  for (const open of [channel.open, ...channel.earlier]) {
    try {
      return open(sealed);
    } catch {
      continue;
    }
  }
  return null;
}

export function dropCoordinatorChannel(jobId: string): void {
  coordinatorChannels.delete(jobId);
}

const PROOF_SHAPE = /^[A-Za-z0-9+/_-]{1,4096}={0,2}$/;

export function proofString(value: unknown): string | null {
  return typeof value === "string" && PROOF_SHAPE.test(value) ? value : null;
}
