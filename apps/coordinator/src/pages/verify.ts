import { defaultRekorClient, fingerprintIn, verifyRekor, type RekorVerification } from "../hosts/blessed";
import { isAirGapped } from "../env";
import type { App, AppDeps } from "../http";
import type { BlessedBuild } from "../types";
import Verify, { type VerifyProps } from "@/pages/verify";
import { originOf, sitePage } from "./view";
import { dayCopy } from "../time-zone";

export type VerifyLookup =
  | null
  | { kind: "unreadable" }
  | { kind: "not_found"; sha256: string }
  | { kind: "found"; build: BlessedBuild; rekor: RekorVerification };

function shortHash(sha256: string): string {
  return sha256.length > 20 ? `${sha256.slice(0, 8)} … ${sha256.slice(-6)}` : sha256;
}

const REKOR_COPY: Record<RekorVerification["status"], string> = {
  verified: "Same fingerprint in the public Sigstore log.",
  recorded: "Recorded in the public Sigstore log. Open the entry to check.",
  mismatch: "Sigstore lists a different fingerprint. Don’t run this file.",
  not_found: "Entry missing from Sigstore. Delete the download.",
  unavailable: "Sigstore didn’t respond. Entry linked below.",
  unrecorded: "On the official build list.",
};

function resultView(lookup: VerifyLookup): VerifyProps["result"] {
  if (!lookup) return null;
  if (lookup.kind === "unreadable") return { ok: false, title: "Not a Fingerprint", text: "Paste all 64 letters and numbers of the file’s SHA-256.", facts: [], log: null };
  if (lookup.kind === "not_found") {
    return { ok: false, title: "Not Official", text: "No official build has this fingerprint. Don’t run it. Download NeuronPool again.", facts: [], log: null };
  }
  const { build, rekor } = lookup;
  const bad = rekor.status === "mismatch" || rekor.status === "not_found";
  const withdrawn = build.revoked_at != null;
  return {
    ok: !withdrawn && !bad,
    title: withdrawn ? "Withdrawn Build" : bad ? "Mismatch" : "Official Build",
    text: withdrawn ? "Run neuronpool update." : REKOR_COPY[rekor.status],
    facts: [
      { label: "Version", value: build.version },
      { label: "For", value: build.platform },
      ...(build.released_at != null ? [{ label: "Released", value: dayCopy(build.released_at) }] : []),
      ...(build.revoked_at != null ? [{ label: "Withdrawn", value: dayCopy(build.revoked_at) }] : []),
      { label: "SHA-256", value: build.sha256 },
    ],
    log: "url" in rekor && rekor.url ? { href: rekor.url, label: "Open Sigstore entry" } : null,
  };
}

export function verifyPageHtml(opts: { query: string; lookup: VerifyLookup; builds: BlessedBuild[]; origin: string }): string {
  const props: VerifyProps = {
    query: opts.query,
    result: resultView(opts.lookup),
    builds: opts.builds.map((build) => ({
      sha256: build.sha256,
      short: shortHash(build.sha256),
      version: build.version,
      platform: build.platform,
      ok: build.revoked_at == null,
      log: build.rekor_uuid?.trim() ? `https://search.sigstore.dev/?uuid=${encodeURIComponent(build.rekor_uuid)}` : null,
    })),
  };
  return sitePage("verify", Verify, props, {
    title: "Verify Build",
    description: "Check that your copy of the NeuronPool app is an official release, against our list and the public Sigstore log.",
    path: "/verify",
    origin: opts.origin,
  });
}

export function registerVerifyRoutes(app: App, deps: AppDeps) {
  app.get("/verify", async (c) => {
    const store = c.get("store");
    const query = (c.req.query("sha256") ?? "").trim();
    const builds = await store.listBlessedBuilds();

    let lookup: VerifyLookup = null;
    if (query !== "") {
      const sha256 = fingerprintIn(query);
      const build = sha256 ? await store.getBlessedBuild(sha256) : null;
      if (!sha256) {
        lookup = { kind: "unreadable" };
      } else if (!build) {
        lookup = { kind: "not_found", sha256 };
      } else {
        const rekorClient = isAirGapped(c.env) ? null : (deps.rekor ?? defaultRekorClient());
        const rekor = await verifyRekor(build, rekorClient);
        lookup = { kind: "found", build, rekor };
      }
    }

    c.header("Cache-Control", "public, max-age=60");
    return c.html(verifyPageHtml({ query, lookup, builds, origin: originOf(c) }));
  });
}
