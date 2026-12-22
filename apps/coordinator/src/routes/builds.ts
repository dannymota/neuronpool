import {
  defaultRekorClient,
  hostInRolloutCohort,
  ingestManifest,
  latestBlessedBuildForPlatform,
  publicBlessedBuild,
  publicReleaseManifest,
  releaseAssetUrl,
  rolloutPercent,
  verifyRekor,
  fingerprintIn,
} from "../hosts/blessed";
import { isAirGapped } from "../env";
import { readBody, type App, type AppDeps } from "../http";

export function registerBuildsRoutes(app: App, deps: AppDeps) {
  app.post("/v1/releases/manifest", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const body = await readBody(c);
    const manifest = typeof body.manifest === "string" ? body.manifest : null;
    const signature = typeof body.signature === "string" ? body.signature : null;
    if (!manifest || !signature) {
      return c.json({ error: "missing_manifest_or_signature" }, 400);
    }
    const result = await ingestManifest(store, manifest, signature, c.env.RELEASE_PUBKEY, now);
    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }
    return c.json({
      ok: true,
      version: result.version,
      blessed: result.blessed,
      revoked: result.revoked,
    });
  });

  app.get("/v1/releases/manifest", async (c) => {
    const store = c.get("store");
    const manifests = await store.listReleaseManifests();
    c.header("Cache-Control", "public, max-age=60");
    return c.json({ manifests: manifests.map(publicReleaseManifest) });
  });

  app.get("/v1/blessed-builds", async (c) => {
    const store = c.get("store");
    const builds = await store.listBlessedBuilds();
    c.header("Cache-Control", "public, max-age=60");
    return c.json({ builds: builds.map(publicBlessedBuild) });
  });

  app.get("/v1/releases/latest", async (c) => {
    const store = c.get("store");
    const now = deps.now?.() ?? Date.now();
    const platform = c.req.query("platform")?.trim();
    const channel = (c.req.query("channel") ?? "stable").trim() || "stable";
    const host = c.req.query("host")?.trim() || null;
    if (!platform) return c.json({ error: "missing_platform" }, 400);

    const build = latestBlessedBuildForPlatform(await store.listBlessedBuilds(), platform);
    if (!build) return c.json({ error: "no_release", platform }, 404);

    const percent = rolloutPercent(now - build.released_at);
    const inCohort = host ? hostInRolloutCohort(host, build.version, percent) : true;
    const rollout = { percent, in_cohort: inCohort };
    c.header("Cache-Control", "public, max-age=60");

    if (!inCohort) {
      return c.json({ version: build.version, platform, channel, rollout, update_available: false });
    }

    const manifest = await store.getReleaseManifest(build.version);
    const url = releaseAssetUrl(build.version, platform);
    return c.json({
      version: build.version,
      platform,
      channel,
      sha256: build.sha256,
      rekor_uuid: build.rekor_uuid,
      url,
      sig_url: `${url}.sig`,
      cert_url: `${url}.pem`,
      manifest: manifest?.manifest_json ?? null,
      signature: manifest?.signature ?? null,
      rollout,
      update_available: true,
    });
  });

  app.get("/v1/blessed-builds/:sha256", async (c) => {
    const store = c.get("store");
    const sha256 = fingerprintIn(c.req.param("sha256"));
    if (!sha256) return c.json({ error: "invalid_sha256" }, 400);
    const build = await store.getBlessedBuild(sha256);
    if (!build) return c.json({ error: "not_found", sha256 }, 404);
    const rekorClient = isAirGapped(c.env) ? null : (deps.rekor ?? defaultRekorClient());
    const rekor = await verifyRekor(build, rekorClient);
    c.header("Cache-Control", "public, max-age=60");
    return c.json({
      build: publicBlessedBuild(build),
      blessed: build.revoked_at == null,
      rekor,
    });
  });
}
