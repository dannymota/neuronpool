import { computerName } from "../hosts/name";
import { TRAINED } from "../training/private";
import { timedFetch } from "../outside";
import { chunkMessage, FILE_ID, isOpenModelId, MAX_EXAMPLE_BYTES, MAX_EXAMPLES, METHODS_FOR, MIN_EXAMPLES, parseTrainerMessage, readExampleFile, type ExampleProblem, type ExampleRefusal, type ExampleShape, type TrainingPlan, type FileKind, type ModelFile, type ReadExamples, type TrainingMethod } from "@neuronpool/shared";
import type { Context } from "hono";
import { randomId } from "../crypto";
import { filesFor, incomingFile, readFile, sendFile, sha256Bytes, type FilePartRef } from "../files";
import { verifyEd25519 } from "../hosts/blessed";
import { accountFromCookie, accountFromManagingKey, hostFromToken, readBody, safeJson, type App, type AppDeps, type Vars } from "../http";
import { HubError, hubFor, type HubFetch } from "../models/hub";
import { isTrainedName } from "../training/private";
import { memoryOf } from "../models/library";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import type { NeuronpoolStore } from "../storage/store";
import { draftFolder, draftKey, isActive, removeTraining } from "../training/cleanup";
import { draftOf, makePlan, PlanError, readAsk, readyDraft, searchTeachable, type PlanProblem } from "../training/plan";
import { planOf, resultOf, ROUNDS_KEPT, trainingFile, trainingHubFor, type RoomView } from "../training/keeper";
import type { Account, Bindings, Host, Training } from "../types";

const LONGEST_SHOWN = 500;

function clipped(value: unknown): unknown {
  if (typeof value === "string") return value.length > LONGEST_SHOWN ? `${value.slice(0, LONGEST_SHOWN)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 20).map(clipped);
  return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, held]) => [name, clipped(held)])) : value;
}

type Ctx = Context<{ Bindings: Bindings; Variables: Vars }>;

const REFUSALS: Record<ExampleProblem, string> = {
  empty: "The file is empty. Upload a file with at least 8 examples.",
  unreadable: "No examples could be read. Use JSON Lines, JSON, CSV or TSV with a question and an answer in each row, or plain text.",
  mixed: "The rows are of different kinds. Keep one kind of example in a file.",
  not_text: "Upload JSON Lines, JSON, CSV, TSV or plain text, saved as UTF-8.",
  broken: "The JSON is broken or ends early. Fix it and upload the file again.",
  unclosed_quote: "A quote is opened and never closed. Fix it and upload the file again.",
  unknown_columns: "No column has a known name. Name the columns prompt and answer, or prompt, chosen and rejected.",
  too_few: `Upload at least ${MIN_EXAMPLES} examples.`,
  too_many: `A file holds up to ${MAX_EXAMPLES.toLocaleString("en-US")} examples. Split it into smaller files.`,
  too_large: `A file can be up to ${MAX_EXAMPLE_BYTES / (1024 * 1024)} MB. Split it into smaller files.`,
  unsupported: "Tool calls can't be trained on. Remove the rows that call tools, or keep only their plain messages.",
};

const KINDS: Record<FileKind, string> = {
  zip: "This is a ZIP or Excel file. ",
  parquet: "This is a Parquet file. ",
  gzip: "This file is compressed. ",
  pdf: "This is a PDF. ",
  image: "This is a picture. ",
  binary: "This is not a text file. ",
};

const SHAPES: Record<ExampleShape, string> = { answers: "answers", choices: "choices", ratings: "ratings", questions: "questions without an answer", text: "plain text" };

function whereIn(found: ExampleRefusal): string {
  if (found.kinds) return `The file has ${Object.entries(found.kinds).map(([shape, count]) => `${count} rows of ${SHAPES[shape as ExampleShape]}`).join(" and ")}. `;
  if (found.reason && found.reason !== "tool_calls") return KINDS[found.reason];
  return found.row ? `Row ${found.row}: ` : "";
}

function refusalOf(found: ExampleRefusal) {
  const where = whereIn(found);
  return { error: found.error, message: `${where}${REFUSALS[found.error]}`, ...(found.row ? { row: found.row } : {}), ...(found.reason ? { reason: found.reason } : {}), ...(found.kinds ? { kinds: found.kinds } : {}) };
}

async function uploadedFile(c: Ctx): Promise<Uint8Array | null> {
  if (!/^multipart\/form-data/i.test(c.req.header("Content-Type") ?? "")) return new Uint8Array(await c.req.arrayBuffer());
  const form = await c.req.formData().catch(() => null);
  const file = [...(form?.values() ?? [])].find((value): value is File => typeof value !== "string");
  return file ? new Uint8Array(await file.arrayBuffer()) : null;
}

export const MAX_TRAININGS = 100;
export const MAX_DRAFTS = 20;
export const MAX_ACTIVE_TRAININGS = 3;
export const MAX_TRAINING_COMPUTERS = 64;
const MAX_PIECES = 60;
const STORED_AT_LEAST = 5_000_000_000;
const STORED_PER_WEIGHTS = 20;
const BYTES_PER_WEIGHT = 4;

function mostStored(training: Training): number {
  const plan = safeJson(training.plan_json) as Partial<TrainingPlan> | null;
  const weights = Math.max((plan?.model ?? []).reduce((sum, file) => sum + file.size, 0), (plan?.params ?? 0) * BYTES_PER_WEIGHT);
  return STORED_AT_LEAST + weights * STORED_PER_WEIGHTS;
}
const isPiece = (value: unknown, at: number): value is FilePartRef => {
  const piece = value as Partial<FilePartRef> | null;
  return typeof piece === "object" && piece !== null && piece.partNumber === at + 1 && typeof piece.etag === "string";
};
const MAX_FILE = 95 * 1024 * 1024;

const PLAN_STATUS: Record<PlanProblem, 400 | 404 | 422> = {
  name_required: 400,
  unknown_method: 400,
  base_required: 400,
  teacher_required: 400,
  unsupported_model: 422,
  no_engine: 422,
  too_large_to_retrain: 422,
  different_words: 422,
  examples_required: 400,
  wrong_examples: 422,
  text_required: 400,
  goal_required: 400,
};
const HUB_STATUS = { unreachable: 502, unknown_model: 404, needs_permission: 403, no_files: 422, offline: 409 } as const;


const MOST_NAME = 60;

export function freeName(wanted: string, taken: readonly string[]): string {
  const used = new Set(taken.map((name) => name.toLowerCase()));
  for (let number = 1; ; number += 1) {
    const ending = number === 1 ? "" : ` ${number}`;
    const name = `${[...wanted].slice(0, MOST_NAME - ending.length).join("")}${ending}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

export async function canSee(store: NeuronpoolStore, training: Training, accountId: string): Promise<boolean> {
  if (training.account_id === accountId) return true;
  return training.pool_id !== null && (await store.getPoolMembership(training.pool_id, accountId)) !== null;
}

export type TrainingSummary = {
  id: string;
  name: string;
  method: TrainingMethod;
  base: string;
  status: Training["status"];
  progress: number;
  error: string | null;
  model: string | null;
  pool: string | null;
  mine: boolean;
  created_at: number;
  finished_at: number | null;
};

export function summaryOf(training: Training, accountId: string): TrainingSummary {
  return {
    id: training.id,
    name: training.name,
    method: training.method,
    base: training.base_name,
    status: training.status,
    progress: training.progress,
    error: training.error,
    model: training.model_id,
    pool: training.pool_id,
    mine: training.account_id === accountId,
    created_at: training.created_at,
    finished_at: training.finished_at,
  };
}

export function registerTrainingRoutes(app: App, deps: AppDeps) {
  const reach: HubFetch = deps.hubFetch ?? timedFetch();
  const clock = () => deps.now?.() ?? Date.now();
  const roomsOf = (c: Ctx) => trainingHubFor(c.get("store"), filesFor(deps, c.env), c.env.TRAINING_ROOM);
  const person = async (c: Ctx, now: number): Promise<Account | null> => (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(c.get("store"), c.req.header("Authorization")));

  const asking = async (c: Ctx, work: (account: Account, now: number) => Promise<Response>): Promise<Response> => {
    const now = clock();
    const account = await person(c, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_API");
    const allowed = await rateLimit(binding, `training:${account.id}`, windowSec);
    if (!allowed.allowed) {
      c.header("Retry-After", String(allowed.retryAfterSec));
      return c.json({ error: "rate_limited" }, 429);
    }
    try {
      return await work(account, now);
    } catch (error) {
      if (error instanceof HubError) return c.json({ error: error.code }, HUB_STATUS[error.code]);
      if (error instanceof PlanError) return c.json({ error: error.code }, PLAN_STATUS[error.code]);
      throw error;
    }
  };

  const seeing = (c: Ctx, work: (training: Training, account: Account, now: number) => Promise<Response>) =>
    asking(c, async (account, now) => {
      const training = await c.get("store").getTraining(c.req.param("id") ?? "");
      return training && (await canSee(c.get("store"), training, account.id)) ? work(training, account, now) : c.json({ error: "unknown_training" }, 404);
    });

  const owning = (c: Ctx, work: (training: Training, account: Account, now: number) => Promise<Response>) =>
    seeing(c, async (training, account, now) => (training.account_id === account.id ? work(training, account, now) : c.json({ error: "forbidden" }, 403)));

  const usable = async (store: NeuronpoolStore, account: Account, ids: string[]): Promise<Host[] | { error: string; computer?: string }> => {
    const hosts = await Promise.all(ids.map((id) => store.getHost(id)));
    for (const host of hosts) {
      if (!host || host.account_id !== account.id || host.revoked_at != null) return { error: "unknown_host" };
      if (host.library_rev == null) return { error: "host_needs_update", computer: computerName(host) };
      if (await store.activeTrainingForHost(host.id)) return { error: "host_busy", computer: computerName(host) };
    }
    return hosts as Host[];
  };

  app.get("/v1/training/models", (c) => asking(c, async () => c.json({ models: await searchTeachable(hubFor(reach, c.env), c.req.query("q") ?? "") })));

  app.post("/v1/trainings/examples", (c) =>
    asking(c, async (account) => {
      const file = await uploadedFile(c);
      const found: ReadExamples = file ? readExampleFile(file) : { ok: false, error: "empty" };
      if (!found.ok) return c.json(refusalOf(found), found.error === "too_large" ? 413 : 422);
      const id = randomId();
      const answer = { id, shape: found.shape, count: found.examples.length, skipped: found.skipped, ...(found.skippedRows ? { skipped_rows: found.skippedRows } : {}), ...(found.converted ? { converted: found.converted } : {}), methods: METHODS_FOR[found.shape], first: clipped(found.examples[0]) };
      const files = filesFor(deps, c.env);
      await files.put(draftKey(account.id, id), draftOf(found), { type: "application/jsonl" });
      await files.keepNewest(draftFolder(account.id), MAX_DRAFTS);
      return c.json(answer);
    }),
  );

  app.get("/v1/trainings", (c) =>
    asking(c, async (account) => {
      const store = c.get("store");
      const [own, shared] = await Promise.all([store.listOwnTrainings(account.id), store.listTrainingsForAccount(account.id, 100)]);
      const rows = [...own, ...shared.filter((row) => row.account_id !== account.id)].sort((a, b) => b.created_at - a.created_at);
      return c.json({ trainings: rows.map((row) => summaryOf(row, account.id)) });
    }),
  );

  app.post("/v1/trainings", (c) =>
    asking(c, async (account, now) => {
      const store = c.get("store");
      const files = filesFor(deps, c.env);
      const body = await readBody(c);
      const ask = readAsk(body);
      const own = await store.listOwnTrainings(account.id);
      if (own.filter((row) => isActive(row) || row.status === "done").length >= MAX_TRAININGS) return c.json({ error: "too_many_trainings" }, 409);
      if (own.filter(isActive).length >= MAX_ACTIVE_TRAININGS) return c.json({ error: "too_many_running" }, 409);
      const pool = typeof body.pool === "string" && body.pool ? body.pool : null;
      if (pool && !(await store.getPoolMembership(pool, account.id))) return c.json({ error: "unknown_pool" }, 404);
      if ([ask.base, ask.teacher].some((id) => id && isTrainedName(id))) return c.json({ error: "trained_base" }, 422);
      const wanted = Array.isArray(body.computers) ? [...new Set(body.computers.filter((id): id is string => typeof id === "string"))].slice(0, MAX_TRAINING_COMPUTERS) : [];
      if (wanted.length === 0) return c.json({ error: "computers_required" }, 400);
      const hosts = await usable(store, account, wanted);
      if ("error" in hosts) return c.json(hosts, hosts.error === "unknown_host" ? 404 : 409);

      const id = randomId();
      let examples: { file: ModelFile; count: number; text: Uint8Array } | null = null;
      if (ask.examples) {
        const draft = /^[0-9a-f-]{36}$/.test(ask.examples) ? await readFile(files, draftKey(account.id, ask.examples)) : null;
        if (!draft) return c.json({ error: "examples_required" }, 400);
        const { text, count } = readyDraft(ask.method, draft);
        const file: ModelFile = { part: "model", name: "examples.jsonl", size: text.byteLength, sha256: await sha256Bytes(text), urls: [`/v1/trainings/${id}/files/examples.jsonl`] };
        examples = { file, count, text };
      }
      const made = await makePlan(hubFor(reach, c.env), ask, examples, Math.floor(now / 1000) % 2 ** 31);
      const small = hosts.find((host) => memoryOf(host) < made.memory);
      if (small) return c.json({ error: "too_big", computer: computerName(small), memory: made.memory }, 422);

      if (examples) await files.put(trainingFile(id, "examples.jsonl"), examples.text, { type: "application/jsonl" });
      const training: Training = {
        id,
        account_id: account.id,
        pool_id: pool,
        name: freeName(ask.name, own.map((row) => row.name)),
        method: ask.method,
        base_name: made.baseName,
        plan_json: JSON.stringify(made.plan),
        goal_json: JSON.stringify(made.goal),
        status: "running",
        progress: 0,
        error: null,
        result_json: null,
        model_id: null,
        created_at: now,
        updated_at: now,
        finished_at: null,
      };
      if (!(await store.startTraining(training, MAX_ACTIVE_TRAININGS))) {
        if (examples) await files.remove([trainingFile(id, "examples.jsonl")]);
        return c.json({ error: "too_many_running" }, 409);
      }
      for (const host of hosts) await store.addTrainingComputer({ training_id: id, host_id: host.id, account_id: account.id, added_at: now });
      await roomsOf(c).open({ training, plan: made.plan, weightBytes: made.weightBytes, hosts: hosts.map((host) => host.id), now });
      await Promise.all(hosts.map((host) => store.bumpHostLibrary(host.id)));
      return c.json({ ok: true, training: summaryOf(training, account.id) }, 201);
    }),
  );

  app.get("/v1/trainings/:id", (c) =>
    seeing(c, async (training, account, now) => {
      const store = c.get("store");
      const view: RoomView | null = isActive(training) ? await roomsOf(c).view(training.id, now) : null;
      const asked = c.req.query("round");
      if (asked !== undefined) {
        const round = /^\d{1,9}$/.test(asked) ? await store.getTrainingRound(training.id, Number(asked)) : null;
        return round ? c.json({ round: JSON.parse(round.record_json) }) : c.json({ error: "unknown_round" }, 404);
      }
      const rounds = await store.listRoundSummaries(training.id, ROUNDS_KEPT);
      return c.json({ training: summaryOf(training, account.id), live: view, rounds, files: resultOf(training)?.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) ?? [] });
    }),
  );

  app.post("/v1/trainings/:id/share", (c) =>
    owning(c, async (training, account, now) => {
      const store = c.get("store");
      const { pool } = await readBody(c);
      if (pool !== null && (typeof pool !== "string" || !(await store.getPoolMembership(pool, account.id)))) return c.json({ error: "unknown_pool" }, 404);
      if (isActive(training)) return c.json({ error: "still_running" }, 409);
      const shared = await store.updateTraining(training.id, { pool_id: pool, updated_at: now });
      return shared ? c.json({ ok: true, training: summaryOf(shared, account.id) }) : c.json({ error: "unknown_training" }, 404);
    }),
  );

  app.post("/v1/trainings/:id/finish", (c) =>
    owning(c, async (training, _account, now) => {
      if (!isActive(training)) return c.json({ error: "already_over" }, 409);
      await roomsOf(c).finish(training.id, now);
      return c.json({ ok: true });
    }),
  );

  app.post("/v1/trainings/:id/stop", (c) =>
    owning(c, async (training, _account, now) => {
      if (!isActive(training)) return c.json({ error: "already_over" }, 409);
      await roomsOf(c).stop(training.id, now);
      return c.json({ ok: true });
    }),
  );

  app.post("/v1/trainings/:id/remove", (c) =>
    owning(c, async (training, _account, now) => {
      await removeTraining(c.get("store"), filesFor(deps, c.env), roomsOf(c), training, now);
      return c.json({ ok: true });
    }),
  );

  app.post("/v1/trainings/:id/computers", (c) =>
    seeing(c, async (training, account, now) => {
      if (!isActive(training)) return c.json({ error: "already_over" }, 409);
      const store = c.get("store");
      const host = await usable(store, account, [String((await readBody(c)).computer ?? "")]);
      if ("error" in host) return c.json(host, host.error === "unknown_host" ? 404 : 409);
      if ((await store.listTrainingComputers(training.id)).length >= MAX_TRAINING_COMPUTERS) return c.json({ error: "too_many_computers" }, 409);
      await store.addTrainingComputer({ training_id: training.id, host_id: host[0]!.id, account_id: account.id, added_at: now });
      await roomsOf(c).invite(training.id, host[0]!.id);
      await store.bumpHostLibrary(host[0]!.id);
      return c.json({ ok: true });
    }),
  );

  app.post("/v1/trainings/:id/computers/remove", (c) =>
    asking(c, async (account, now) => {
      const store = c.get("store");
      const training = await store.getTraining(c.req.param("id") ?? "");
      if (!training) return c.json({ error: "unknown_training" }, 404);
      const id = String((await readBody(c)).computer ?? "");
      const row = (await store.listTrainingComputers(training.id)).find((item) => item.host_id === id);
      if (!row || (row.account_id !== account.id && training.account_id !== account.id)) return c.json({ error: "unknown_host" }, 404);
      await store.removeTrainingComputer(training.id, id);
      if (isActive(training)) await roomsOf(c).leave(training.id, id, now);
      await store.bumpHostLibrary(id);
      return c.json({ ok: true });
    }),
  );

  app.get("/v1/trainings/:id/files/:name", (c) =>
    asking(c, async (account) => {
      const store = c.get("store");
      const training = await store.getTraining(c.req.param("id") ?? "");
      if (!training || !(await canSee(store, training, account.id))) return c.json({ error: "unknown_training" }, 404);
      const name = c.req.param("name") ?? "";
      if (name === "examples.jsonl" && training.account_id !== account.id && !(await store.listTrainingComputers(training.id)).some((row) => row.account_id === account.id)) return c.json({ error: "file_not_found" }, 404);
      const stored = name === "examples.jsonl" ? name : resultOf(training)?.files.find((file) => file.name === name)?.id;
      if (!stored) return c.json({ error: "file_not_found" }, 404);
      const sent = await sendFile(filesFor(deps, c.env), trainingFile(training.id, stored), c.req.header("Range"), { "Content-Disposition": `attachment; filename="${name}"` });
      return sent ?? c.json({ error: "file_not_found" }, 404);
    }),
  );

  const helping = async (c: Ctx, work: (training: Training, host: Host, now: number) => Promise<Response>): Promise<Response> => {
    const store = c.get("store");
    const account = await hostFromToken(store, c.req.header("Authorization"));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const id = c.req.query("computer") ?? "";
    const [training, host, computers] = await Promise.all([store.getTraining(c.req.param("id") ?? ""), store.getHost(id), store.listTrainingComputers(c.req.param("id") ?? "")]);
    if (!training || !host || host.account_id !== account.id || host.revoked_at != null || !computers.some((row) => row.host_id === id)) return c.json({ error: "unknown_training" }, 404);
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_API");
    const allowed = await rateLimit(binding, `trainer:${host.id}`, windowSec);
    if (allowed.allowed) return work(training, host, clock());
    c.header("Retry-After", String(allowed.retryAfterSec));
    return c.json({ error: "rate_limited" }, 429);
  };

  app.get("/v1/host/trainings/:id", (c) =>
    helping(c, async (training) => (isActive(training) ? c.json({ id: training.id, name: training.name, plan: planOf(training) }) : c.json({ error: "already_over" }, 410))),
  );

  app.post("/v1/host/trainings/:id/say", (c) =>
    helping(c, async (training, host, now) => {
      if (!isActive(training)) return c.json({ order: { do: "stop" } });
      const message = parseTrainerMessage(await c.req.json().catch(() => null), host.id);
      if (!message) return c.json({ error: "bad_message" }, 400);
      if (message.say === "chunk" && host.sign_pubkey) {
        const { signature } = message.chunk;
        if (!signature || !verifyEd25519(host.sign_pubkey, new TextEncoder().encode(chunkMessage(training.id, host.id, message.chunk)), signature)) return c.json({ error: "bad_signature" }, 400);
      }
      return c.json({ order: await roomsOf(c).hear(training.id, host.id, message, now) });
    }),
  );

  const stillRunning = async (c: Ctx, id: string): Promise<boolean> => {
    const current = await c.get("store").getTraining(id);
    return current !== null && isActive(current);
  };

  const hasRoom = async (c: Ctx, training: Training): Promise<boolean> => (await filesFor(deps, c.env).used(trainingFile(training.id, ""))) < mostStored(training);

  const ownFile = (c: Ctx, host: Host): string | null => {
    const file = c.req.param("file") ?? "";
    return FILE_ID.test(file) && file.startsWith(`${host.id}.`) ? file : null;
  };

  app.get("/v1/host/trainings/:id/files/:file", (c) =>
    helping(c, async (training) => {
      const file = c.req.param("file") ?? "";
      const sent = FILE_ID.test(file) ? await sendFile(filesFor(deps, c.env), trainingFile(training.id, file), c.req.header("Range")) : null;
      return sent ?? c.json({ error: "file_not_found" }, 404);
    }),
  );

  app.put("/v1/host/trainings/:id/files/:file", (c) =>
    helping(c, async (training, host) => {
      const file = ownFile(c, host);
      const sha256 = c.req.header("X-File-Hash") ?? "";
      if (!file || !/^[0-9a-f]{64}$/.test(sha256)) return c.json({ error: "bad_file" }, 400);
      if (!isActive(training)) return c.json({ error: "already_over" }, 410);
      const body = await incomingFile(c.req.raw, MAX_FILE);
      if (!body) return c.json({ error: "bad_file" }, 400);
      if (!(await hasRoom(c, training))) return c.json({ error: "training_full" }, 413);
      const files = filesFor(deps, c.env);
      const key = trainingFile(training.id, file);
      if (!(await files.put(key, body, { type: "application/octet-stream", sha256 }))) return c.json({ error: "damaged" }, 422);
      if (await stillRunning(c, training.id)) return c.json({ ok: true });
      await files.remove([key]);
      return c.json({ error: "already_over" }, 410);
    }),
  );

  app.post("/v1/host/trainings/:id/files/:file/begin", (c) =>
    helping(c, async (training, host) => {
      const file = ownFile(c, host);
      if (!file || !isActive(training)) return c.json({ error: "bad_file" }, 400);
      if (!(await hasRoom(c, training))) return c.json({ error: "training_full" }, 413);
      return c.json({ upload: await filesFor(deps, c.env).begin(trainingFile(training.id, file), "application/octet-stream") });
    }),
  );

  app.put("/v1/host/trainings/:id/files/:file/pieces/:number", (c) =>
    helping(c, async (training, host) => {
      const file = ownFile(c, host);
      const number = Number(c.req.param("number"));
      const upload = c.req.query("upload") ?? "";
      if (!file || !upload || !Number.isInteger(number) || number < 1 || number > MAX_PIECES) return c.json({ error: "bad_file" }, 400);
      const body = await incomingFile(c.req.raw, MAX_FILE);
      if (!body) return c.json({ error: "bad_file" }, 400);
      const piece = await filesFor(deps, c.env).part(trainingFile(training.id, file), upload, number, body).catch(() => null);
      return piece ? c.json({ piece }) : c.json({ error: "upload_gone" }, 409);
    }),
  );

  app.post("/v1/host/trainings/:id/files/:file/end", (c) =>
    helping(c, async (training, host) => {
      const file = ownFile(c, host);
      const body = await readBody(c);
      const pieces = Array.isArray(body.pieces) ? body.pieces.slice(0, MAX_PIECES) : [];
      if (!file || typeof body.upload !== "string" || pieces.length === 0 || !pieces.every(isPiece)) return c.json({ error: "bad_file" }, 400);
      const files = filesFor(deps, c.env);
      const key = trainingFile(training.id, file);
      const wanted = typeof body.size === "number" ? body.size : null;
      const size = await files.finish(key, body.upload, pieces).catch(() => files.size(key));
      if (size === null) return c.json({ error: "upload_gone" }, 409);
      const refused = !(await stillRunning(c, training.id)) ? "already_over" : wanted !== null && wanted !== size ? "damaged" : null;
      if (!refused) return c.json({ size });
      await files.remove([key]);
      return c.json({ error: refused }, refused === "damaged" ? 422 : 410);
    }),
  );
}

export async function trainedModelFor(store: NeuronpoolStore, accountId: string, id: string): Promise<Training | null> {
  if (!isOpenModelId(id) || !id.startsWith(TRAINED)) return null;
  const training = await store.findTrainingByModel(id);
  return training && (await canSee(store, training, accountId)) ? training : null;
}
