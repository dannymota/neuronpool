import type { MiddlewareHandler } from "hono";
import { BUILD_NAME } from "@/document";
import type { AppDeps, Vars } from "./http";
import type { Bindings } from "./types";

export type SharedCache = Pick<Cache, "match" | "put">;

export const SHARED_PATHS: ReadonlySet<string> = new Set(["/status", "/benchmarks", "/v1/slo", "/v1/network/readiness"]);

function platformCache(): SharedCache | null {
  return (globalThis as { caches?: { default?: SharedCache } }).caches?.default ?? null;
}

export function sharedAnswers(deps: Pick<AppDeps, "sharedCache">): MiddlewareHandler<{ Bindings: Bindings; Variables: Vars }> {
  return async (c, next) => {
    const cache = deps.sharedCache ?? platformCache();
    if (!cache || c.req.method !== "GET" || !SHARED_PATHS.has(c.req.path)) return next();
    const key = new Request(new URL(`${c.req.path}?build=${encodeURIComponent(BUILD_NAME)}`, c.req.url));
    const held = await cache.match(key).catch(() => undefined);
    if (held) return new Response(held.body, held);
    await next();
    if (c.res.status !== 200 || c.res.headers.has("Set-Cookie")) return;
    const kept = cache.put(key, c.res.clone()).catch(() => undefined);
    try {
      c.executionCtx.waitUntil(kept);
    } catch {
      await kept;
    }
  };
}
