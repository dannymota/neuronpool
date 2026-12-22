import { HOST_TOKEN_PREFIX } from "@neuronpool/shared";
import {
  DEVICE_CODE_EXPIRES_SEC,
  DEVICE_CODE_INTERVAL_SEC,
  USER_CODE_LENGTH,
  formatUserCode,
  generateDeviceCode,
  generateUserCode,
  hashDeviceCode,
  normalizeUserCode,
} from "../accounts/device";
import { randomId, sha256Hex } from "../crypto";
import { accountFromCookie, endingOf, givenName, hostTokenRowFromHeader, readBody, type App, type AppDeps } from "../http";
import { devicePageHtml } from "../pages/device";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import type { NeuronpoolStore } from "../storage/store";
import type { DeviceCode } from "../types";

function appOrigin(appUrl: string | undefined): string {
  return (appUrl ?? "").replace(/\/$/, "");
}

const POOL_FIELD = "pool:";
const LOST_REPLY_MS = 60_000;

const tokenFor = async (deviceCode: string) => HOST_TOKEN_PREFIX + (await sha256Hex(`computer-token:${deviceCode}`)).slice(0, 48);

function deviceError(error: string, status: 400 | 401 | 429 = 400) {
  return { body: { error }, status };
}

async function issueDeviceCode(
  store: {
    createDeviceCode(row: DeviceCode): Promise<DeviceCode>;
  },
  now: number,
  appUrl: string,
  computer: Pick<DeviceCode, "hostname" | "replaces">,
): Promise<{
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}> {
  const plaintext = generateDeviceCode();
  const hashed = await hashDeviceCode(plaintext);
  const origin = appOrigin(appUrl);
  let lastError: unknown;
  for (let i = 0; i < 8; i++) {
    const userCode = generateUserCode();
    try {
      await store.createDeviceCode({
        device_code: hashed,
        user_code: userCode,
        account_id: null,
        status: "pending",
        expires_at: now + DEVICE_CODE_EXPIRES_SEC * 1000,
        interval_s: DEVICE_CODE_INTERVAL_SEC,
        last_polled_at: null,
        created_at: now,
        ...computer,
      });
      const verification_uri = `${origin}/device`;
      return {
        device_code: plaintext,
        user_code: userCode,
        verification_uri,
        verification_uri_complete: `${verification_uri}?user_code=${userCode}`,
        expires_in: DEVICE_CODE_EXPIRES_SEC,
        interval: DEVICE_CODE_INTERVAL_SEC,
      };
    } catch (err) {
      lastError = err;
      const code = (err as { code?: string }).code;
      if (code === "user_code_taken") continue;
      throw err;
    }
  }
  throw lastError ?? new Error("user_code_taken");
}

function tooSoon(row: DeviceCode, now: number): boolean {
  if (row.last_polled_at == null) return false;
  return now - row.last_polled_at < row.interval_s * 1000;
}

const emailOf = async (store: NeuronpoolStore, accountId: string): Promise<string | null> => (await store.getAccountById(accountId))?.email ?? null;

const MISSED_LOOKS = 4;
const LOOK_AGAIN_SEC = 3;

const APPROVED_KEPT_MS = 60_000;

export function registerDeviceRoutes(app: App, deps: AppDeps) {
  app.post("/v1/device/code", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_DEVICE");
    const rl = await rateLimit(binding, c.req.header("CF-Connecting-IP") ?? "anon", windowSec);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ error: "rate_limited" }, 429);
    }
    const store = c.get("store");
    const [body, before] = [await readBody(c).catch(() => ({}) as Record<string, unknown>), await hostTokenRowFromHeader(store, c.req.header("Authorization"))];
    const issued = await issueDeviceCode(store, now, c.env.APP_URL, { hostname: givenName(body.hostname) || null, replaces: before?.id ?? null });
    return c.json(issued);
  });

  app.post("/v1/device/token", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const body = await readBody(c);
    const deviceCode = typeof body.device_code === "string" ? body.device_code : "";
    const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
    if (!deviceCode) return c.json(deviceError("invalid_request").body, 400);
    if (
      grantType &&
      grantType !== "urn:ietf:params:oauth:grant-type:device_code"
    ) {
      return c.json(deviceError("unsupported_grant_type").body, 400);
    }
    const store = c.get("store");
    const hashed = await hashDeviceCode(deviceCode);
    const row = await store.getDeviceCode(hashed);
    if (!row) {
      const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_JOIN");
      const rl = await rateLimit(binding, `device-guess:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
      if (!rl.allowed) {
        c.header("Retry-After", String(rl.retryAfterSec));
        return c.json({ error: "rate_limited" }, 429);
      }
      return c.json(deviceError("invalid_grant").body, 400);
    }
    if (tooSoon(row, now)) return c.json(deviceError("slow_down").body, 400);
    await store.recordDeviceCodePoll(hashed, now);

    const approved = row.status === "approved" && now < row.expires_at + APPROVED_KEPT_MS;
    if (row.status === "expired" || (now >= row.expires_at && !approved)) {
      if (row.status !== "expired") await store.expireDeviceCode(hashed, now);
      return c.json(deviceError("expired_token").body, 400);
    }
    if (row.status === "used") {
      const again = await tokenFor(deviceCode);
      const made = await store.findHostTokenByHash(await sha256Hex(again));
      if (!made || now - made.created_at > LOST_REPLY_MS) return c.json(deviceError("invalid_grant").body, 400);
      return c.json({ access_token: again, token_type: "Bearer", token: again, account: await emailOf(store, made.account_id) });
    }
    if (row.status === "pending") return c.json(deviceError("authorization_pending").body, 400);
    if (row.status === "denied") return c.json(deviceError("access_denied").body, 400);
    if (row.status !== "approved" || !row.account_id) {
      return c.json(deviceError("invalid_grant").body, 400);
    }

    const consumed = await store.consumeDeviceCode(hashed, now - APPROVED_KEPT_MS);
    if (!consumed?.account_id) return c.json(deviceError("invalid_grant").body, 400);

    const plaintext = await tokenFor(deviceCode);
    await store.createHostToken({
      id: randomId(),
      account_id: consumed.account_id,
      prefix: plaintext.slice(0, 16),
      ending: endingOf(plaintext),
      name: consumed.hostname || "Computer",
      token_hash: await sha256Hex(plaintext),
      created_at: now,
      pool_ids: consumed.pool_ids ?? null,
    });
    if (consumed.replaces) await store.retireHostToken(consumed.replaces, now);
    return c.json({ access_token: plaintext, token_type: "Bearer", token: plaintext, account: await emailOf(store, consumed.account_id) });
  });

  app.get("/device", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const raw = c.req.query("user_code") ?? "";
    const next = raw
      ? `/device?user_code=${encodeURIComponent(normalizeUserCode(raw))}`
      : "/device";
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(`/login?next=${encodeURIComponent(next)}`);
    const user = { email: account.email };
    const userCode = normalizeUserCode(raw);
    if (!userCode) return c.html(devicePageHtml({ kind: "form" }, user, now));
    const row = userCode.length === USER_CODE_LENGTH ? await c.get("store").getDeviceCodeByUserCode(userCode) : null;
    if (!row) return c.html(devicePageHtml({ kind: "form", userCode: userCode.slice(0, 2 * USER_CODE_LENGTH), error: "unknown_code" }, user, now));
    if (row.status === "used" && row.account_id === account.id) {
      return c.html(devicePageHtml({ kind: "added", userCode: formatUserCode(row.user_code) }, user, now));
    }
    if (row.status === "used") return c.html(devicePageHtml({ kind: "invalid", error: "used" }, user, now));
    if (row.status === "expired" || now >= row.expires_at) {
      return c.html(devicePageHtml({ kind: "invalid", error: "expired" }, user, now));
    }
    if (row.status === "approved" && row.account_id === account.id) {
      const waiting = now - (row.last_polled_at ?? row.created_at) < MISSED_LOOKS * row.interval_s * 1000;
      if (waiting) c.header("Refresh", String(LOOK_AGAIN_SEC));
      return c.html(devicePageHtml({ kind: waiting ? "waiting" : "stopped", userCode: formatUserCode(row.user_code) }, user, now));
    }
    if (row.status === "denied") return c.html(devicePageHtml({ kind: "denied", userCode: formatUserCode(row.user_code) }, user, now));
    if (row.status !== "pending") {
      return c.html(devicePageHtml({ kind: "invalid", error: "not_pending" }, user, now));
    }
    return c.html(devicePageHtml({ kind: "ready", userCode: row.user_code, name: row.hostname ?? null, expiresAt: row.expires_at, pools: (await c.get("store").listPoolsForAccount(account.id)).map(({ id, name }) => ({ id, name })) }, user, now));
  });

  app.post("/device/deny", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const body = await readBody(c);
    const userCode = normalizeUserCode(typeof body.user_code === "string" ? body.user_code : "");
    const back = userCode ? `/device?user_code=${encodeURIComponent(userCode)}` : "/device";
    if (!account) return c.redirect(`/login?next=${encodeURIComponent(back)}`);
    if (userCode) await c.get("store").denyDeviceCode(userCode, now);
    return c.redirect(back);
  });

  app.post("/device/approve", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const body = await readBody(c);
    const userCode = normalizeUserCode(typeof body.user_code === "string" ? body.user_code : "");
    if (!account) {
      const next = userCode ? `/device?user_code=${encodeURIComponent(userCode)}` : "/device";
      return c.redirect(`/login?next=${encodeURIComponent(next)}`);
    }
    const user = { email: account.email };
    if (!userCode) return c.html(devicePageHtml({ kind: "form", error: "missing_code" }, user, now), 400);
    const mine = new Set((await c.get("store").listPoolsForAccount(account.id)).map((pool) => pool.id));
    const chosen = Object.keys(body).filter((name) => name.startsWith(POOL_FIELD) && mine.has(name.slice(POOL_FIELD.length))).map((name) => name.slice(POOL_FIELD.length));
    const approved = await c.get("store").approveDeviceCode(userCode, account.id, now, chosen);
    if (!approved) {
      const row = await c.get("store").getDeviceCodeByUserCode(userCode);
      if (row?.account_id === account.id && (row.status === "approved" || row.status === "used")) return c.redirect(`/device?user_code=${encodeURIComponent(row.user_code)}`);
      if (!row) return c.html(devicePageHtml({ kind: "invalid", error: "unknown_code" }, user, now), 400);
      if (row.status === "used") return c.html(devicePageHtml({ kind: "invalid", error: "used" }, user, now), 400);
      if (row.status === "expired" || now >= row.expires_at) {
        return c.html(devicePageHtml({ kind: "invalid", error: "expired" }, user, now), 400);
      }
      return c.html(devicePageHtml({ kind: "invalid", error: "not_pending" }, user, now), 400);
    }
    c.set("change", { target: approved.user_code });
    return c.redirect(`/device?user_code=${encodeURIComponent(approved.user_code)}`);
  });
}
