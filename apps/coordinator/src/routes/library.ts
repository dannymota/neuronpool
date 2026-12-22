import { computerName } from "../hosts/name";
import { timedFetch } from "../outside";
import { hostOnline, isModelKind, modelMemory } from "@neuronpool/shared";
import type { Context } from "hono";
import { isAirGapped } from "../env";
import { readBody, speakerFrom, speaksFor, textOf, type App, type AppDeps, type Speaker } from "../http";
import { HubError, hubFor, modelDetails, pickVersion, searchModels, type HubFetch } from "../models/hub";
import { addModel, addModelToMany, heldModels, LIBRARY_ADD_MOST, ownComputer, removeModel, retryModel, spaceOn, versionFor, type LibraryProblem } from "../models/library";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import type { Account, Bindings } from "../types";
import type { Vars } from "../http";
import { trainedDetails } from "../training/finished";
import { trainedModelFor } from "./training";

type Ctx = Context<{ Bindings: Bindings; Variables: Vars }>;

const STATUS: Record<LibraryProblem, 404 | 409 | 422> = {
  unknown_host: 404,
  host_needs_update: 409,
  unknown_model: 404,
  unknown_version: 404,
  too_big: 422,
  too_many_models: 422,
};

const HUB_STATUS = { unreachable: 502, unknown_model: 404, needs_permission: 403, no_files: 422, offline: 409 } as const;

export function registerLibraryRoutes(app: App, deps: AppDeps) {
  const reach: HubFetch = deps.hubFetch ?? timedFetch();
  const hub = (c: Ctx) => hubFor(reach, c.env);
  const asking = async (c: Ctx, work: (account: Account, now: number, speaker: Speaker) => Promise<Response>): Promise<Response> => {
    const now = deps.now?.() ?? Date.now();
    const speaker = await speakerFrom(c, c.get("store"), now);
    if (!speaker) return c.json({ error: "unauthorized" }, 401);
    const account = speaker.account;
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_API");
    const allowed = await rateLimit(binding, `library:${account.id}`, windowSec);
    if (!allowed.allowed) {
      c.header("Retry-After", String(allowed.retryAfterSec));
      return c.json({ error: "rate_limited" }, 429);
    }
    try {
      return await work(account, now, speaker);
    } catch (error) {
      if (error instanceof HubError) return c.json({ error: error.code }, HUB_STATUS[error.code]);
      throw error;
    }
  };

  app.get("/v1/library/search", (c) =>
    asking(c, async () => {
      if (isAirGapped(c.env)) return c.json({ models: [], offline: true });
      const kind = c.req.query("kind") || "chat";
      if (!isModelKind(kind)) return c.json({ error: "unknown_kind" }, 400);
      return c.json({ models: await searchModels(reach, kind, c.req.query("q") ?? "") });
    }),
  );

  app.get("/v1/library/model", (c) =>
    asking(c, async (account, now) => {
      const trained = await trainedModelFor(c.get("store"), account.id, c.req.query("id") ?? "");
      const model = (trained && trainedDetails(trained)) ?? (await modelDetails(hub(c), { repo: c.req.query("repo") ?? "", id: c.req.query("id") }));
      const hosts = await c.get("store").listHosts(account.id);
      const held = await c.get("store").listHostModels(hosts.map((row) => row.id));
      const room = Number(c.req.query("room"));
      const published = model.versions.filter((version) => !version.made);
      return c.json({
        ...(Number.isFinite(room) && room > 0 ? { fits: pickVersion(published, room)?.quant ?? null } : {}),
        model: { ...model, sees: model.kind === "chat" && model.versions.some((version) => version.files.some((file) => file.part === "mmproj")), earns: model.alias && model.versions.some((version) => version.quant === model.aliasQuant?.toUpperCase()) ? model.aliasQuant : null, versions: model.versions.map(({ quant, size, made }) => ({ quant, size, memory: modelMemory(size), ...(made ? { made } : {}) })) },
        computers: hosts
          .filter((host) => host.revoked_at == null)
          .map((host) => ({ host, space: spaceOn(host, held, model) }))
          .map(({ host, space }) => ({
            id: host.id,
            name: computerName(host),
            online: hostOnline(host.last_heartbeat_at, now),
            ready: host.library_rev != null,
            memory: space.memory,
            free: space.free,
            room: space.most,
            fast: space.fast,
            best: versionFor(model.versions, space)?.quant ?? null,
            fits: versionFor(model.versions, space) !== null,
            has: held.some((row) => row.host_id === host.id && row.model_id === model.id),
          })),
      });
    }),
  );

  app.get("/v1/library", (c) =>
    asking(c, async (account, now) => c.json({ models: (await heldModels(c.get("store"), account.id, now)).models })),
  );

  const reached = async (c: Ctx, speaker: Speaker): Promise<boolean> => {
    const host = await c.get("store").getHost(c.req.param("id")!);
    return host != null && speaksFor(speaker, host);
  };

  app.post("/v1/hosts/:id/models", (c) =>
    asking(c, async (account, now, speaker) => {
      if (!(await reached(c, speaker))) return c.json({ error: "unknown_host" }, STATUS.unknown_host);
      const own = await ownComputer(c.get("store"), account, c.req.param("id")!);
      if (typeof own === "string") return c.json({ error: own }, STATUS[own]);
      const body = await readBody(c);
      const trained = typeof body.id === "string" ? await trainedModelFor(c.get("store"), account.id, body.id) : null;
      const details = (trained && trainedDetails(trained)) ?? (await modelDetails(hub(c), { repo: textOf(body, "repo"), id: typeof body.id === "string" ? body.id : undefined }));
      const added = await addModel(c.get("store"), account, c.req.param("id")!, details, typeof body.quant === "string" && body.quant ? body.quant : null, now);
      if (!added.ok) return c.json({ error: added.error }, STATUS[added.error]);
      return c.json({ ok: true, model: { id: added.row.model_id, name: added.row.name, quant: added.row.quant, size: added.row.size_bytes } });
    }),
  );

  app.post("/v1/library/add", (c) =>
    asking(c, async (account, now, speaker) => {
      const body = await readBody(c);
      const hosts = Array.isArray(body.hosts) ? body.hosts.filter((id): id is string => typeof id === "string" && id !== "") : [];
      if (hosts.length === 0) return c.json({ error: "hosts_required" }, 400);
      if (hosts.length > LIBRARY_ADD_MOST) return c.json({ error: "too_many_hosts", most: LIBRARY_ADD_MOST }, 400);
      const trained = typeof body.id === "string" ? await trainedModelFor(c.get("store"), account.id, body.id) : null;
      const details = (trained && trainedDetails(trained)) ?? (await modelDetails(hub(c), { repo: textOf(body, "repo"), id: typeof body.id === "string" ? body.id : undefined }));
      const results = await addModelToMany(c.get("store"), account, (host) => speaksFor(speaker, host), hosts, details, typeof body.quant === "string" && body.quant ? body.quant : null, now);
      return c.json({ ok: results.every((result) => result.ok), most: LIBRARY_ADD_MOST, results });
    }),
  );

  app.post("/v1/hosts/:id/models/remove", (c) =>
    asking(c, async (account, _now, speaker) => {
      if (!(await reached(c, speaker))) return c.json({ error: "unknown_host" }, STATUS.unknown_host);
      const body = await readBody(c);
      const problem = await removeModel(c.get("store"), account, c.req.param("id")!, textOf(body, "model"));
      return problem ? c.json({ error: problem }, STATUS[problem]) : c.json({ ok: true });
    }),
  );

  app.post("/v1/hosts/:id/models/retry", (c) =>
    asking(c, async (account, now, speaker) => {
      if (!(await reached(c, speaker))) return c.json({ error: "unknown_host" }, STATUS.unknown_host);
      const body = await readBody(c);
      const problem = await retryModel(c.get("store"), account, c.req.param("id")!, textOf(body, "model"), now);
      return problem ? c.json({ error: problem }, STATUS[problem]) : c.json({ ok: true });
    }),
  );
}
