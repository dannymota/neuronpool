import { hostOnline } from "@neuronpool/shared";
import { recordAudit } from "../accounts/audit";
import { fromHex, sha256Hex, toHex } from "../crypto";
import type { App, AppDeps } from "../http";
import { normalizePoolSplitMode } from "../billing/pool-split";
import { inviteProblem, makeInvite, managesPool } from "../pools/invites";
import type { NeuronpoolStore } from "../storage/store";
import type { DiscordLink, Pool, PoolInvite, PoolMember } from "../types";

export const DISCORD_PING = 1;
export const DISCORD_APPLICATION_COMMAND = 2;
export const DISCORD_CHANNEL_MESSAGE = 4;
export const DISCORD_EPHEMERAL = 64;
export const DISCORD_SUB_COMMAND = 1;

const encoder = new TextEncoder();
const INVITE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export const DISCORD_PUBLIC_KEY_BYTES = 32;
export const DISCORD_TIMESTAMP_TOLERANCE_SEC = 300;

export const DISCORD_SIGNATURE_BYTES = 64;

type DiscordOption = { name?: string; type?: number; value?: unknown; options?: DiscordOption[] };
type DiscordCommandData = { name?: string; options?: DiscordOption[] };
type DiscordInteraction = {
  type?: number;
  user?: { id?: string };
  member?: { user?: { id?: string } };
  data?: DiscordCommandData;
};

function isHex(value: string, byteLen: number): boolean {
  return value.length === byteLen * 2 && /^[0-9a-f]+$/i.test(value);
}

async function importVerifyKey(publicKeyHex: string): Promise<CryptoKey | null> {
  if (!isHex(publicKeyHex, DISCORD_PUBLIC_KEY_BYTES)) return null;
  try {
    return await crypto.subtle.importKey("raw", new Uint8Array(fromHex(publicKeyHex)), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    return null;
  }
}

export async function verifyDiscordSignature(
  publicKeyHex: string,
  timestamp: string | undefined,
  body: string,
  signatureHex: string | undefined,
): Promise<boolean> {
  if (!timestamp || !signatureHex || !isHex(signatureHex, DISCORD_SIGNATURE_BYTES)) return false;
  const key = await importVerifyKey(publicKeyHex.trim());
  if (!key) return false;
  try {
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      new Uint8Array(fromHex(signatureHex)),
      encoder.encode(timestamp + body),
    );
  } catch {
    return false;
  }
}

export function discordPong(): { type: number } {
  return { type: DISCORD_PING };
}

export function discordEphemeral(content: string): {
  type: number;
  data: { content: string; flags: number };
} {
  return {
    type: DISCORD_CHANNEL_MESSAGE,
    data: { content, flags: DISCORD_EPHEMERAL },
  };
}

function optionMap(options: DiscordOption[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const opt of options ?? []) {
    if (typeof opt.name === "string" && (typeof opt.value === "string" || typeof opt.value === "number")) {
      out[opt.name] = String(opt.value);
    }
  }
  return out;
}

export function parseNeuronpoolCommand(data: DiscordCommandData | undefined): {
  command: string;
  options: Record<string, string>;
} {
  const name = data?.name?.trim() ?? "";
  const options = data?.options ?? [];
  const sub = options[0];
  if (name === "neuronpool" && sub && (sub.type === DISCORD_SUB_COMMAND || sub.options || !("value" in sub))) {
    return { command: sub.name?.trim() ?? "", options: optionMap(sub.options) };
  }
  return { command: name, options: optionMap(options) };
}

function discordUserId(payload: DiscordInteraction): string | undefined {
  const id = payload.member?.user?.id ?? payload.user?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function joinUrl(appUrl: string | undefined, code: string): string {
  return `${(appUrl ?? "").replace(/\/$/, "")}/join/${code}`;
}

function notLinkedMessage(): string {
  return "Not linked. Run `/neuronpool link key:<your API key>` with a key from the NeuronPool dashboard.";
}

function poolRoleCopy(role: string): string {
  if (role === "owner") return "Owner";
  if (role === "admin") return "Admin";
  if (role === "member") return "Member";
  if (role === "auditor") return "Auditor";
  return role;
}

function poolSplitCopy(mode: unknown): string {
  return normalizePoolSplitMode(mode) === "pro_rata_tokens" ? "Pro-rata" : "Host keeps";
}

function poolPublicSpendCopy(allow: number | undefined): string {
  return allow === 1 ? "Allowed" : "In-pool only";
}

function inviteUsesCopy(invite: PoolInvite): string {
  const cap = invite.max_uses === null ? "∞" : String(invite.max_uses);
  return `${invite.uses}/${cap}`;
}

function inviteExpiryCopy(expiresAt: number | null): string {
  return expiresAt == null ? "never" : new Date(expiresAt).toISOString();
}

function inviteMessage(pool: Pool, invite: PoolInvite, appUrl: string | undefined): string {
  return [
    `Invite for **${pool.name}** (${poolRoleCopy(invite.role)}): ${joinUrl(appUrl, invite.code)}`,
    `Uses ${inviteUsesCopy(invite)} · Expires ${inviteExpiryCopy(invite.expires_at)} · Created ${new Date(invite.created_at).toISOString()}`,
  ].join("\n");
}

async function resolvePool(
  store: NeuronpoolStore,
  accountId: string,
  link: DiscordLink,
  poolIdOpt: string | undefined,
): Promise<{ pool: Pool; membership: PoolMember } | { error: string }> {
  const tryPool = async (poolId: string) => {
    const pool = await store.getPool(poolId);
    const membership = pool ? await store.getPoolMembership(pool.id, accountId) : null;
    if (!pool || !membership) return null;
    return { pool, membership };
  };

  if (poolIdOpt) {
    const hit = await tryPool(poolIdOpt);
    if (!hit) return { error: "You're not a member of that pool (or it does not exist)." };
    return hit;
  }
  if (link.pool_id) {
    const hit = await tryPool(link.pool_id);
    if (hit) return hit;
  }
  const pools = await store.listPoolsForAccount(accountId);
  const first = pools[0];
  if (!first) return { error: "You're not in a pool yet. Join one, then re-run this command." };
  const membership = await store.getPoolMembership(first.id, accountId);
  if (!membership) return { error: "You're not in a pool yet. Join one, then re-run this command." };
  return { pool: first, membership };
}

async function handleLink(
  store: NeuronpoolStore,
  discordUserId: string,
  key: string | undefined,
  now: number,
): Promise<string> {
  const token = key?.trim();
  if (!token) {
    return "Pass your NeuronPool API key: `/neuronpool link key:<your key>`. The key is never stored.";
  }
  const row = await store.findApiKeyByHash(await sha256Hex(token));
  if (!row) {
    return "That API key was not recognized. Mint one on the dashboard and try `/neuronpool link` again.";
  }
  let pool = row.pool_id ? await store.getPool(row.pool_id) : null;
  if (!pool) {
    const pools = await store.listPoolsForAccount(row.account_id);
    pool = pools[0] ?? null;
  }
  const poolId = pool?.id ?? null;
  await store.upsertDiscordLink({
    discord_user_id: discordUserId,
    account_id: row.account_id,
    pool_id: poolId,
    created_at: now,
    updated_at: now,
  });
  try {
    await recordAudit(store, {
      actor_type: "account",
      actor_id: row.account_id,
      action: "discord.link",
      target_type: "discord_user",
      target_id: discordUserId,
      meta: { status: 200 },
      ts: now,
    });
  } catch {
  }
  const poolBit = pool
    ? ` Linked pool: **${pool.name}** (\`${pool.id}\`).`
    : " You are not in a pool. Join one, then run link again.";
  return `Linked Discord to your NeuronPool account.${poolBit}`;
}

async function handleInvite(
  store: NeuronpoolStore,
  accountId: string,
  link: DiscordLink,
  poolIdOpt: string | undefined,
  appUrl: string | undefined,
  now: number,
): Promise<string> {
  const resolved = await resolvePool(store, accountId, link, poolIdOpt);
  if ("error" in resolved) return resolved.error;
  const { pool, membership } = resolved;
  for (const invite of await store.listPoolInvites(pool.id)) {
    if (invite.role === "member" && !(await inviteProblem(store, invite, null, now))) return inviteMessage(pool, invite, appUrl);
  }
  if (!managesPool(membership)) {
    return `No live invite for **${pool.name}**. Ask a pool owner or admin to run \`/neuronpool invite\`.`;
  }
  const invite = await makeInvite(store, { poolId: pool.id, role: "member", maxUses: null, expiresAt: null, createdBy: accountId }, now);
  if (!invite) return "Could not mint an invite code. Try again.";
  try {
    await recordAudit(store, {
      actor_type: "account",
      actor_id: accountId,
      action: "pool.invite.create",
      target_type: "pool",
      target_id: pool.id,
      meta: { status: 200 },
      ts: now,
    });
  } catch {
  }
  return inviteMessage(pool, invite, appUrl);
}

async function handleStatus(
  store: NeuronpoolStore,
  accountId: string,
  link: DiscordLink,
  poolIdOpt: string | undefined,
  now: number,
): Promise<string> {
  const resolved = await resolvePool(store, accountId, link, poolIdOpt);
  if ("error" in resolved) return resolved.error;
  const { pool, membership } = resolved;
  const members = await store.listPoolMembers(pool.id);
  const hostIds = await store.listPoolHosts(pool.id);
  let online = 0;
  for (const id of hostIds) {
    const host = await store.getHost(id);
    if (host && hostOnline(host.last_heartbeat_at, now)) online += 1;
  }
  return [
    `**${pool.name}** (\`${pool.id}\`)`,
    `Role: ${poolRoleCopy(membership.role)}`,
    `Members: ${members.length}`,
    `Hosts online: ${online} / ${hostIds.length}`,
    `Split: ${poolSplitCopy(pool.split_mode)}`,
    `Public fallback: ${poolPublicSpendCopy(pool.allow_public_spend)}`,
  ].join("\n");
}

async function handleApplicationCommand(
  store: NeuronpoolStore,
  payload: DiscordInteraction,
  appUrl: string | undefined,
  now: number,
): Promise<ReturnType<typeof discordEphemeral>> {
  const userId = discordUserId(payload);
  if (!userId) return discordEphemeral("Could not read your Discord user id.");

  const { command, options } = parseNeuronpoolCommand(payload.data);
  if (command === "link") {
    return discordEphemeral(await handleLink(store, userId, options.key, now));
  }

  const link = await store.getDiscordLinkByUserId(userId);
  if (!link) return discordEphemeral(notLinkedMessage());

  if (command === "invite") {
    return discordEphemeral(await handleInvite(store, link.account_id, link, options.pool_id, appUrl, now));
  }
  if (command === "status") {
    return discordEphemeral(await handleStatus(store, link.account_id, link, options.pool_id, now));
  }
  return discordEphemeral("Unknown command. Try `/neuronpool link`, `/neuronpool invite`, or `/neuronpool status`.");
}

export function registerDiscordRoutes(app: App, deps: AppDeps) {
  app.post("/discord/interactions", async (c) => {
    const publicKey = c.env.DISCORD_PUBLIC_KEY?.trim();
    if (!publicKey) return c.json({ error: "discord_unconfigured" }, 503);

    const body = await c.req.text();
    const timestamp = c.req.header("X-Signature-Timestamp");
    const signature = c.req.header("X-Signature-Ed25519");
    const ok = await verifyDiscordSignature(publicKey, timestamp, body, signature);
    if (!ok) return c.text("invalid request signature", 401);
    const nowSec = (deps.now?.() ?? Date.now()) / 1000;
    if (Math.abs(nowSec - Number(timestamp)) > DISCORD_TIMESTAMP_TOLERANCE_SEC) {
      return c.text("stale request timestamp", 401);
    }

    let payload: DiscordInteraction;
    try {
      payload = JSON.parse(body || "{}") as DiscordInteraction;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    if (payload.type === DISCORD_PING) return c.json(discordPong());

    if (payload.type === DISCORD_APPLICATION_COMMAND) {
      const store = c.get("store");
      const now = deps.now?.() ?? Date.now();
      return c.json(await handleApplicationCommand(store, payload, c.env.APP_URL, now));
    }

    return c.json({ error: "unknown_interaction_type" }, 400);
  });
}
