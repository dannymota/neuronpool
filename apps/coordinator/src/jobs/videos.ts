import { hostOnline } from "@neuronpool/shared";
import { eachAlone } from "../cron";
import { readFile, type FileStore } from "../files";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, Job } from "../types";
import { dropJobPlaintext, moveOn, rememberJobPlaintext, takeJobPlaintext, type JobFailoverContext } from "./failover";
import type { Ring } from "./ring";

export const MOST_VIDEO_TURNS = 3;
const MOST_LOOKED_AT = 100;

const askKey = (jobId: string) => `media/ask/${jobId}`;

export async function keepVideoAsk(files: FileStore, jobId: string): Promise<void> {
  const asked = takeJobPlaintext(jobId);
  if (asked) await files.put(askKey(jobId), new TextEncoder().encode(JSON.stringify(asked)), { type: "application/json" });
}

export async function dropVideoAsk(files: FileStore, jobId: string): Promise<void> {
  dropJobPlaintext(jobId);
  await files.remove([askKey(jobId)]);
}

async function askedFor(files: FileStore, jobId: string): Promise<JobFailoverContext | null> {
  const kept = await readFile(files, askKey(jobId));
  return kept ? (JSON.parse(new TextDecoder().decode(kept)) as JobFailoverContext) : null;
}

type Moving = { store: NeuronpoolStore; files: FileStore; ring: Ring; now: number };

export async function moveVideo({ store, files, ring, now }: Moving, job: Job): Promise<boolean> {
  if (job.kind !== "video" || (job.attempt ?? 0) >= MOST_VIDEO_TURNS) return false;
  const asked = await askedFor(files, job.id);
  if (!asked) return false;
  rememberJobPlaintext(job.id, asked);
  const next = await moveOn(store, job.id, now);
  if (next) await ring(next.id);
  return next !== null;
}

function letDown(job: Job, host: Host | null, now: number): boolean {
  if (!host || host.revoked_at != null || !hostOnline(host.last_heartbeat_at, now)) return true;
  if (job.status === "queued") return host.paused_at != null;
  return job.lease_expires_at != null && job.lease_expires_at < now;
}

export async function moveStrandedVideos(moving: Moving): Promise<number> {
  const { store, now } = moving;
  const open = await store.listOpenVideos(MOST_LOOKED_AT);
  const ids = [...new Set(open.flatMap((job) => job.host_id ?? job.assigned_host_id ?? []))];
  const hosts = new Map((await store.listHostsByIds(ids)).map((host) => [host.id, host]));
  let moved = 0;
  await eachAlone(
    "move_videos",
    open.filter((job) => letDown(job, hosts.get(job.host_id ?? job.assigned_host_id ?? "") ?? null, now)),
    async (job) => {
      if (await moveVideo(moving, job)) moved += 1;
    },
  );
  return moved;
}
