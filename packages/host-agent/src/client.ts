import { type SealedEnvelope, buildAttestationMessage, challengeMessage, type Posture } from "@neuronpool/shared";
import { open, rename, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import type { Library, LibraryReport, LinePiece, StoredFile, TrainerMessage, TrainerOrder } from "@neuronpool/shared";
import { ATTEMPT_HEADER, HOST_ID_HEADER, PROTOCOL_VERSION } from "@neuronpool/shared";
import { computeBuildHash } from "./build";
import type { HostConfig } from "./config";
import { collectEdrDeviceId, type EdrReport } from "./edr";
import type { HardwareSummary } from "./hardware";
import type { LeasedJob } from "./serve";
import { loadOrCreateKeys, sign, type HostKeys } from "./keys";
import { AnswerStoppedError, isJobGoneStatus, JobGoneError } from "./abort";
import { DownloadError } from "./download";
import { AnswerLine } from "./link";
import type { MediaFile } from "./media";
import { checkedCopy, type TrainingJob } from "./training";

const TRAINING_TRIES = 6;
const ANSWER_TRIES = 4;
const REQUEST_WAIT_MS = 30_000;
const SLOWEST_BYTES_PER_MS = 50;

const waitFor = (bytes: number) => REQUEST_WAIT_MS + Math.ceil(bytes / SLOWEST_BYTES_PER_MS);

function request(url: string, init: RequestInit = {}, bytes = 0): Promise<Response> {
  const limit = AbortSignal.timeout(waitFor(bytes));
  return fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit }).then((res) => {
    const [asked, answered] = [new URL(url).origin, res.redirected ? new URL(res.url).origin : null];
    if (answered && answered !== asked && !res.ok) throw new ServerMoved(asked, answered);
    return res;
  });
}

export class ServerMoved extends Error {
  constructor(from: string, to: string) {
    super(`${from} now answers at ${to}. Sign in there with: neuronpool login --api ${to}`);
  }
}
const TRAINING_PIECE = 90 * 1024 * 1024;

export type LibraryKnown = { rev: number; report: LibraryReport[] | null; order?: [run: number, seq: number] };

function libraryFields(known: LibraryKnown | undefined) {
  if (!known) return {};
  return { library_rev: known.rev, ...(known.report ? { library_report: known.report, ...(known.order ? { library_order: known.order } : {}) } : {}) };
}

export type FoundModel = { id: string; repo: string; name: string; kind: string; size: number | null };
export type HeldModel = {
  id: string;
  name: string;
  kind: string;
  quant: string | null;
  size: number;
  computer: { id: string; name: string; online: boolean };
  state: string;
  done: number;
  error: string | null;
};

export type HostBalance = {
  credits_microusd: number;
  host_earnings_microusd: number;
  host_held_microusd?: number;
};

export type HostEarnedJob = {
  id: string;
  host_id: string;
  model: string;
  completed_at: number;
  total_tokens: number;
  earned_microusd: number;
  pool: boolean;
};

export type HostEarningsResponse = {
  window: { since: number; until: number };
  totals: { jobs: number; total_tokens: number; earned_microusd: number };
  jobs: HostEarnedJob[];
};

export type PauseNews = { reason: string; until?: number | null };

export class NeuronpoolClient {
  constructor(private cfg: HostConfig) {}

  private edrReport(): EdrReport | null {
    return collectEdrDeviceId({ provider: this.cfg.edrProvider });
  }

  private headers(): Record<string, string> {
    if (!this.cfg.hostToken) throw new Error("Sign in first. Run: neuronpool login");
    return {
      Authorization: `Bearer ${this.cfg.hostToken}`,
      "Content-Type": "application/json",
      "X-NeuronPool-Protocol": String(PROTOCOL_VERSION),
      ...(this.cfg.hostId ? { [HOST_ID_HEADER]: this.cfg.hostId } : {}),
      ...(this.attempt === undefined ? {} : { [ATTEMPT_HEADER]: String(this.attempt) }),
    };
  }

  async health(): Promise<{ ok: boolean }> {
    const res = await request(`${this.cfg.apiUrl}/health`);
    if (!res.ok) throw new Error(`health ${res.status}`);
    return res.json() as Promise<{ ok: boolean }>;
  }

  async register(body: {
    os: string;
    hostname: string;
    runner: string;
    models: string[];
    resident?: string[];
    host_id?: string;
    hardware?: HardwareSummary;
    library?: boolean;
    slots?: number;
  }, keys: HostKeys = loadOrCreateKeys()) {
    const buildHash = computeBuildHash();
    const buildNonce = randomUUID();
    const buildSig = Buffer.from(sign(keys.signPriv, buildAttestationMessage(buildNonce, buildHash))).toString(
      "base64",
    );
    const res = await request(`${this.cfg.apiUrl}/v1/host/register`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        ...body,
        pool_id: this.cfg.poolId,
        sign_pubkey: keys.signPub,
        seal_pubkey: keys.sealPub,
        build_hash: buildHash,
        build_nonce: buildNonce,
        build_sig: buildSig,
        edr: this.edrReport(),
      }),
    });
    if (!res.ok) throw new Error(`register ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      host: { id: string; os: string; hostname: string; runner: string; trust_level?: string };
    }>;
  }

  async joinPool(code: string) {
    const res = await request(`${this.cfg.apiUrl}/v1/pools/join`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ code }),
    });
    if (!res.ok) throw new Error(`join ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      pool: { id: string; name: string; role: string };
      joined: boolean;
    }>;
  }

  async attachPoolHost(poolId: string, hostId: string): Promise<void> {
    const res = await request(`${this.cfg.apiUrl}/v1/pools/${poolId}/hosts`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ host_id: hostId }),
    });
    if (!res.ok) throw new Error(`pool attach ${res.status}: ${await res.text()}`);
  }

  async detachPoolHost(poolId: string, hostId: string): Promise<void> {
    const res = await request(`${this.cfg.apiUrl}/v1/pools/${poolId}/hosts/${hostId}`, { method: "DELETE", headers: this.headers() });
    if (!res.ok && res.status !== 404) throw new Error(`pool detach ${res.status}: ${await res.text()}`);
  }

  async pools() {
    const res = await request(`${this.cfg.apiUrl}/v1/pools`, { headers: this.headers() });
    if (!res.ok) throw new Error(`pools ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ pools: Array<{ id: string; name: string; role: string }> }>;
  }

  async poolDetail(poolId: string) {
    const res = await request(`${this.cfg.apiUrl}/v1/pools/${poolId}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`pool ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      pool: {
        id: string;
        name: string;
        role: string;
        split_mode?: string;
        allow_public_spend?: number;
        daily_token_quota?: number;
        member_daily_tokens?: number;
        max_concurrency?: number;
      };
      members: Array<{ account_id: string; role: string }>;
      hosts: Array<{
        id: string;
        online: boolean;
        hostname?: string | null;
        os?: string | null;
        runner?: string | null;
        revoked_at?: number | null;
        max_concurrency?: number | null;
        last_heartbeat_at?: number | null;
        models?: string[];
        arch?: string | null;
        hardware?: {
          arch?: string | null;
          gpus?: Array<{ model?: string; vram_gb?: number }>;
        } | null;
      }>;
      counts: { members: number; hosts: number; online_hosts: number };
      quota?: {
        used?: number;
        daily_token_quota?: number;
        member_daily_tokens?: number;
        max_concurrency?: number;
      };
      usage?: {
        window_days?: number;
        members?: Array<{ total_tokens?: number }>;
      };
    }>;
  }

  async listPoolInvites(poolId: string) {
    const res = await request(`${this.cfg.apiUrl}/v1/pools/${poolId}/invites`, { headers: this.headers() });
    if (!res.ok) throw new Error(`invites ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      invites: Array<{ url: string; role: string; uses?: number; max_uses?: number | null; revoked_at: number | null; expires_at: number | null }>;
    }>;
  }

  async getBalance(): Promise<HostBalance> {
    const res = await request(`${this.cfg.apiUrl}/v1/balance`, { headers: this.headers() });
    if (!res.ok) throw new Error(`balance ${res.status}: ${await res.text()}`);
    return res.json() as Promise<HostBalance>;
  }

  async getHostEarnings(since?: number, limit?: number): Promise<HostEarningsResponse> {
    const qs = new URLSearchParams();
    if (since != null) qs.set("since", String(since));
    if (limit != null) qs.set("limit", String(limit));
    const q = qs.toString();
    const res = await request(`${this.cfg.apiUrl}/v1/host/earnings${q ? `?${q}` : ""}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`host earnings ${res.status}: ${await res.text()}`);
    return res.json() as Promise<HostEarningsResponse>;
  }

  async heartbeat(hostId: string, models?: string[], resident?: string[], paused?: PauseNews | null, known?: LibraryKnown, holding?: string[]) {
    const res = await request(`${this.cfg.apiUrl}/v1/host/heartbeat`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        host_id: hostId,
        models,
        resident,
        ...(paused ? { paused_reason: paused.reason, ...(paused.until ? { paused_until: paused.until } : {}) } : {}),
        ...(holding ? { holding } : {}),
        ...libraryFields(known),
      }),
    });
    if (!res.ok) throw new Error(`heartbeat ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      ok: boolean;
      online: boolean;
      challenge?: { id: string; nonce: string } | null;
      library?: Library;
    }>;
  }

  async answerChallenge(hostId: string, challenge: { id: string; nonce: string }, posture: Posture) {
    const keys = loadOrCreateKeys();
    const buildHash = computeBuildHash();
    const signature = Buffer.from(
      sign(keys.signPriv, challengeMessage(challenge.nonce, buildHash, posture)),
    ).toString("base64");
    const res = await request(`${this.cfg.apiUrl}/v1/host/challenge`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        host_id: hostId,
        challenge_id: challenge.id,
        build_hash: buildHash,
        posture,
        signature,
        edr: this.edrReport(),
      }),
    });
    if (!res.ok) throw new Error(`challenge ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ ok: boolean; reason?: string; trust_level: string }>;
  }

  async rotateHostKeys(body: {
    host_id: string;
    sign_pubkey: string;
    seal_pubkey: string;
    handover_sig: string;
  }) {
    const res = await request(`${this.cfg.apiUrl}/v1/host/keys/rotate`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`rotate ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      ok: boolean;
      host: { id: string; sign_pubkey: string; seal_pubkey: string; prev_key_valid_until: number };
    }>;
  }

  async hosts() {
    const res = await request(`${this.cfg.apiUrl}/v1/hosts`, { headers: this.headers() });
    if (!res.ok) throw new Error(`hosts ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      account?: { email: string } | null;
      hosts: Array<{
        id: string;
        hostname: string;
        os: string;
        runner: string;
        online: boolean;
        revoked_at?: number | null;
        last_heartbeat_at?: number | null;
        max_concurrency?: number | null;
        models?: string[];
        arch?: string | null;
        hardware?: {
          arch?: string | null;
          gpus?: Array<{ model?: string; vram_gb?: number }>;
        } | null;
        reputation?: number;
        probation?: number;
        quarantined?: number;
        sell_idle?: number;
      }>;
    }>;
  }

  async lease(hostId: string, known?: LibraryKnown, holding?: string[]) {
    const res = await request(`${this.cfg.apiUrl}/v1/host/lease`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ host_id: hostId, ...libraryFields(known), ...(holding ? { holding } : {}) }),
    });
    if (!res.ok) throw new Error(`lease ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      job: LeasedJob | null;
      library?: Library;
    }>;
  }

  async sendFile(jobId: string, number: number, file: MediaFile): Promise<void> {
    const res = await request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/files/${number}`, {
      method: "PUT",
      headers: { ...this.headers(), "Content-Type": file.mime },
      body: file.bytes,
    }, file.bytes.byteLength);
    if (isJobGoneStatus(res.status)) throw new JobGoneError(jobId, res.status);
    if (!res.ok) throw new Error(`file ${res.status}: ${await res.text()}`);
  }

  async jobSound(jobId: string, sound: string): Promise<Uint8Array<ArrayBuffer>> {
    const res = await request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/sound/${encodeURIComponent(sound)}`, { headers: this.headers() }, 50 * 1024 * 1024);
    if (!res.ok) throw new Error(`sound ${res.status}: ${await res.text()}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  private trainingUrl(id: string, host: string, rest: string, more: Record<string, string> = {}): string {
    return `${this.cfg.apiUrl}/v1/host/trainings/${id}${rest}?${new URLSearchParams({ computer: host, ...more })}`;
  }

  private async finish(jobId: string, answer: Record<string, unknown>): Promise<void> {
    try {
      const pieces = await this.lines.get(jobId)?.delivered();
      const body = JSON.stringify({ ...answer, ...(pieces ? { pieces } : {}) });
      const res = await this.steadily("complete", () => request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/complete`, { method: "POST", headers: this.headers(), body }, body.length), ANSWER_TRIES);
      if (isJobGoneStatus(res.status)) throw new JobGoneError(jobId, res.status);
      if (!res.ok) throw new Error(`complete ${res.status}: ${await res.text()}`);
    } finally {
      this.hangUp(jobId);
    }
  }

  private async steadily(what: string, send: () => Promise<Response>, tries = TRAINING_TRIES): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      let problem = "no answer";
      try {
        const res = await send();
        if (res.ok || [400, 401, 403, 404, 409, 410, 413].includes(res.status)) return res;
        problem = `${res.status}: ${(await res.text()).slice(0, 200)}`;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        problem = error instanceof Error ? error.message : String(error);
      }
      if (attempt >= tries) throw new Error(`${what} ${problem}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(20_000, 1_000 * 2 ** attempt)));
    }
  }

  async trainingJob(id: string, host: string): Promise<TrainingJob | null> {
    const res = await this.steadily("training", () => request(this.trainingUrl(id, host, ""), { headers: this.headers() }));
    return res.ok ? ((await res.json()) as TrainingJob) : null;
  }

  async sayToTraining(id: string, host: string, message: TrainerMessage): Promise<TrainerOrder> {
    const body = JSON.stringify(message);
    const res = await this.steadily("training", () => request(this.trainingUrl(id, host, "/say"), { method: "POST", headers: this.headers(), body }));
    if (res.status === 404 || res.status === 410) return { do: "stop" };
    if (!res.ok) throw new Error(`training ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { order: TrainerOrder }).order;
  }

  async sendTrainingFile(id: string, host: string, file: string, source: string, size: number, sha256: string): Promise<void> {
    const handle = await open(source, "r");
    const piece = async (at: number, length: number) => {
      const bytes = new Uint8Array(length);
      await handle.read(bytes, 0, length, at);
      return bytes;
    };
    const check = async (res: Response) => {
      if (!res.ok) throw new Error(`training file ${res.status}: ${await res.text()}`);
      return res;
    };
    const headers = { ...this.headers(), "Content-Type": "application/octet-stream" };
    try {
      if (size <= TRAINING_PIECE) {
        const bytes = await piece(0, size);
        await check(await this.steadily("training file", () => request(this.trainingUrl(id, host, `/files/${file}`), { method: "PUT", headers: { ...headers, "X-File-Hash": sha256 }, body: bytes }, size)));
        return;
      }
      const { upload } = (await (await check(await this.steadily("training file", () => request(this.trainingUrl(id, host, `/files/${file}/begin`), { method: "POST", headers: this.headers() })))).json()) as { upload: string };
      const pieces: unknown[] = [];
      for (let at = 0, number = 1; at < size; at += TRAINING_PIECE, number += 1) {
        const bytes = await piece(at, Math.min(TRAINING_PIECE, size - at));
        const res = await check(await this.steadily("training file", () => request(this.trainingUrl(id, host, `/files/${file}/pieces/${number}`, { upload }), { method: "PUT", headers, body: bytes }, bytes.byteLength)));
        pieces.push(((await res.json()) as { piece: unknown }).piece);
      }
      await check(await this.steadily("training file", () => request(this.trainingUrl(id, host, `/files/${file}/end`), { method: "POST", headers: this.headers(), body: JSON.stringify({ upload, pieces, size }) })));
    } finally {
      await handle.close();
    }
  }

  async getTrainingFile(id: string, host: string, file: StoredFile, target: string, signal: AbortSignal): Promise<void> {
    const part = `${target}.part`;
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.steadily("training file", () => request(this.trainingUrl(id, host, `/files/${file.id}`), { headers: this.headers(), signal }, file.size));
      if (!res.ok || !res.body) throw new Error(`training file ${res.status}`);
      await writeFile(part, Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), { signal });
      if (await checkedCopy(part, file.size, file.sha256, signal)) {
        await rename(part, target);
        return;
      }
      if (attempt >= 2) throw new DownloadError("damaged", "a training file did not match its checksum");
    }
  }

  async findModels(query: string, kind = "chat"): Promise<FoundModel[]> {
    const res = await request(`${this.cfg.apiUrl}/v1/library/search?${new URLSearchParams({ q: query, kind })}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`library ${res.status}: ${await res.text()}`);
    const found = (await res.json()) as { models: FoundModel[]; offline?: boolean };
    if (found.offline) throw new Error('library 409: {"error":"offline"}');
    return found.models;
  }

  async heldModels(): Promise<HeldModel[]> {
    const res = await request(`${this.cfg.apiUrl}/v1/library`, { headers: this.headers() });
    if (!res.ok) throw new Error(`library ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { models: HeldModel[] }).models;
  }

  async addModel(hostId: string, model: { repo: string; id: string; quant?: string }) {
    const res = await request(`${this.cfg.apiUrl}/v1/hosts/${hostId}/models`, { method: "POST", headers: this.headers(), body: JSON.stringify(model) });
    if (!res.ok) throw new Error(`library ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { model: { id: string; name: string; quant: string | null; size: number } }).model;
  }

  async removeModel(hostId: string, model: string): Promise<void> {
    const res = await request(`${this.cfg.apiUrl}/v1/hosts/${hostId}/models/remove`, { method: "POST", headers: this.headers(), body: JSON.stringify({ model }) });
    if (!res.ok) throw new Error(`library ${res.status}: ${await res.text()}`);
  }

  private readonly lines = new Map<string, AnswerLine>();
  private attempt: number | undefined;
  private whole: NeuronpoolClient | null = null;
  private live = false;

  get linked(): boolean {
    return this.whole ? this.whole.linked : this.live;
  }

  set linked(open: boolean) {
    this.live = open;
  }

  forAttempt(attempt: number | undefined): NeuronpoolClient {
    const mine = new NeuronpoolClient(this.cfg);
    mine.attempt = attempt;
    mine.whole = this;
    return mine;
  }

  private async openLine(jobId: string): Promise<boolean> {
    if (!this.linked || !this.cfg.hostToken) return false;
    try {
      const line = await AnswerLine.open({ apiUrl: this.cfg.apiUrl, token: this.cfg.hostToken, host: this.cfg.hostId, attempt: this.attempt, job: jobId, stillHeld: () => this.stillHeld(jobId) });
      this.lines.set(jobId, line);
      return true;
    } catch {
      return false;
    }
  }

  private async stillHeld(jobId: string): Promise<"held" | "gone"> {
    const res = await request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/push`, { method: "POST", headers: this.headers(), body: JSON.stringify({ content: "" }) });
    return isJobGoneStatus(res.status) ? "gone" : "held";
  }

  private sayOn(line: AnswerLine, jobId: string, piece: LinePiece): void {
    try {
      line.say(piece);
    } catch (error) {
      if (!(error instanceof AnswerStoppedError)) this.hangUp(jobId);
      throw error;
    }
  }

  private hangUp(jobId: string): void {
    this.lines.get(jobId)?.close();
    this.lines.delete(jobId);
  }

  async start(jobId: string) {
    if (await this.openLine(jobId)) return;
    const res = await this.steadily("start", () => request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/start`, { method: "POST", headers: this.headers(), body: "{}" }), ANSWER_TRIES);
    if (isJobGoneStatus(res.status)) throw new JobGoneError(jobId, res.status);
    if (!res.ok) throw new Error(`start ${res.status}: ${await res.text()}`);
  }

  async push(jobId: string, content: string) {
    const line = this.lines.get(jobId);
    if (line) return content ? this.sayOn(line, jobId, { words: content }) : undefined;
    await this.sendPiece(jobId, { content });
  }

  private readonly sent = new Map<string, number>();

  private async sendPiece(jobId: string, words: { content: string } | { sealed: SealedEnvelope }): Promise<void> {
    const piece = this.sent.get(jobId) ?? 0;
    this.sent.set(jobId, piece + 1);
    const body = JSON.stringify({ ...words, piece });
    const res = await this.steadily("words", () => request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/push`, { method: "POST", headers: this.headers(), body }, body.length), ANSWER_TRIES);
    if (isJobGoneStatus(res.status)) throw new JobGoneError(jobId, res.status);
    if (!res.ok) throw new Error(`words ${res.status}`);
    if (((await res.json().catch(() => ({}))) as { stop?: boolean }).stop === true) throw new AnswerStoppedError(jobId);
  }

  async working(jobId: string, progress?: number) {
    const line = this.lines.get(jobId);
    if (line && progress === undefined) return this.sayOn(line, jobId, { words: "" });
    const res = await request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/push`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ content: "", ...(progress === undefined ? {} : { progress }) }),
    });
    if (isJobGoneStatus(res.status)) throw new JobGoneError(jobId, res.status);
    if (((await res.json().catch(() => ({}))) as { stop?: boolean }).stop === true) throw new AnswerStoppedError(jobId);
  }

  async pushSealed(jobId: string, sealed: SealedEnvelope) {
    const line = this.lines.get(jobId);
    if (line) return this.sayOn(line, jobId, { sealed });
    await this.sendPiece(jobId, { sealed });
  }

  async complete(
    jobId: string,
    result: unknown,
    usage: { prompt_tokens: number; completion_tokens: number; logprobs?: unknown; commitment?: string | null },
  ) {
    const { logprobs, commitment, ...usagePlain } = usage;
    await this.finish(jobId, { result, usage: usagePlain, logprobs: logprobs ?? null, ...(commitment ? { commitment } : {}) });
  }

  async completeSealed(
    jobId: string,
    sealed: SealedEnvelope,
    usage: { prompt_tokens: number; completion_tokens: number; logprobs?: unknown; commitment?: string | null },
  ) {
    const { logprobs, commitment, ...usagePlain } = usage;
    await this.finish(jobId, { sealed, usage: usagePlain, logprobs: logprobs ?? null, ...(commitment ? { commitment } : {}) });
  }

  async registerVerifier(body: { host_id: string; artifact_sha256: string; backend: string; quant?: string | null }) {
    const res = await request(`${this.cfg.apiUrl}/v1/host/verifier`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`verifier ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ ok: boolean }>;
  }

  async leaseVerify(hostId: string) {
    const res = await request(`${this.cfg.apiUrl}/v1/host/verify/lease`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ host_id: hostId }),
    });
    if (!res.ok) throw new Error(`verify lease ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ job: { id: string; model: string; messages: unknown[]; token_ids: number[]; positions: number[] } | null }>;
  }

  async completeVerify(id: string, logprobs: unknown) {
    const res = await request(`${this.cfg.apiUrl}/v1/host/verify/${id}/complete`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ logprobs }),
    });
    if (!res.ok) throw new Error(`verify complete ${res.status}: ${await res.text()}`);
  }

  async fail(jobId: string, error: string) {
    this.hangUp(jobId);
    const body = JSON.stringify({ error });
    await this.steadily("fail", () => request(`${this.cfg.apiUrl}/v1/host/jobs/${jobId}/fail`, { method: "POST", headers: this.headers(), body }), ANSWER_TRIES);
  }

  async requestDeviceCode(): Promise<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  }> {
    const res = await request(`${this.cfg.apiUrl}/v1/device/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(this.cfg.hostToken ? { Authorization: `Bearer ${this.cfg.hostToken}` } : {}) },
      body: JSON.stringify({ hostname: this.cfg.hostname }),
    });
    if (!res.ok) throw new Error(`device code ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete: string;
      expires_in: number;
      interval: number;
    }>;
  }

  async pollDeviceToken(deviceCode: string): Promise<{ access_token?: string; account?: string; error?: string }> {
    const res = await request(`${this.cfg.apiUrl}/v1/device/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; account?: string | null; error?: string };
    if (res.ok && body.access_token) return { access_token: body.access_token, ...(body.account ? { account: body.account } : {}) };
    return { error: res.status >= 500 ? "server_busy" : (body.error ?? `token ${res.status}`) };
  }
}
