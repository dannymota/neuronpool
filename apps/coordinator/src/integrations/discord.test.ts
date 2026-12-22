import { describe, expect, it } from "vitest";
import { sha256Hex, toHex } from "../crypto";
import {
  DISCORD_APPLICATION_COMMAND,
  DISCORD_CHANNEL_MESSAGE,
  DISCORD_EPHEMERAL,
  DISCORD_PING,
  parseNeuronpoolCommand,
  verifyDiscordSignature,
} from "./discord";
import { json, makeApp, signDiscordBody } from "../test-helpers";
import type { Host, Pool } from "../types";

const NOW = 1_710_000_000_000;

async function ed25519Pair(): Promise<{ publicKeyHex: string; privateKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { publicKeyHex: toHex(raw), privateKey: pair.privateKey };
}

async function postInteraction(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  pair: { privateKey: CryptoKey },
  payload: unknown,
  opts: { timestamp?: string; signature?: string; body?: string } = {},
) {
  const timestamp = opts.timestamp ?? "1710000000";
  const body = opts.body ?? JSON.stringify(payload);
  const signature = opts.signature ?? (await signDiscordBody(pair.privateKey, timestamp, body));
  return app.request(
    "/discord/interactions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature-Ed25519": signature,
        "X-Signature-Timestamp": timestamp,
      },
      body,
    },
    env,
  );
}

function commandPayload(command: string, options: Record<string, string> = {}, userId = "discord_user_1") {
  return {
    type: DISCORD_APPLICATION_COMMAND,
    member: { user: { id: userId } },
    data: {
      name: "neuronpool",
      options: [
        {
          name: command,
          type: 1,
          options: Object.entries(options).map(([name, value]) => ({ name, type: 3, value })),
        },
      ],
    },
  };
}

async function seedLinkedOwner(store: ReturnType<typeof makeApp>["store"], plainKey = "sk-neuronpool-test-key") {
  const account = await store.createAccount("discord-owner@example.com", "pw-hash", NOW);
  await store.createApiKey({
    id: "key_discord",
    account_id: account.id,
    name: "discord",
    prefix: "sk-neuronpool-di",
    key_hash: await sha256Hex(plainKey),
    created_at: NOW,
  });
  const pool: Pool = {
    id: "pool_discord",
    owner_account_id: account.id,
    name: "Friends GPU",
    routing_mode: "prefer-pool",
    allow_public_spend: 0,
    created_at: NOW,
    updated_at: NOW,
  };
  await store.createPool(pool);
  await store.addPoolMember({ pool_id: pool.id, account_id: account.id, role: "owner", created_at: NOW });
  return { account, pool, plainKey };
}

describe("Discord interactions Ed25519 verification", () => {
  it("verifies a WebCrypto Ed25519 signature over timestamp + body", async () => {
    const pair = await ed25519Pair();
    const timestamp = "1710000000";
    const body = '{"type":1}';
    const sig = await signDiscordBody(pair.privateKey, timestamp, body);
    expect(await verifyDiscordSignature(pair.publicKeyHex, timestamp, body, sig)).toBe(true);
    expect(await verifyDiscordSignature(pair.publicKeyHex, timestamp, '{"type":2}', sig)).toBe(false);
    expect(await verifyDiscordSignature(pair.publicKeyHex, "999", body, sig)).toBe(false);
    expect(await verifyDiscordSignature(pair.publicKeyHex, timestamp, body, "00".repeat(64))).toBe(false);
    expect(await verifyDiscordSignature(pair.publicKeyHex, timestamp, body, "not-hex")).toBe(false);
    expect(await verifyDiscordSignature("zzzz", timestamp, body, sig)).toBe(false);
  });

  it("503s with a clear error when DISCORD_PUBLIC_KEY is unset", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request(
      "/discord/interactions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Signature-Ed25519": "00".repeat(64), "X-Signature-Timestamp": "1" },
        body: '{"type":1}',
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "discord_unconfigured" });
  });

  it("rejects a missing or bad signature with 401", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;

    const missing = await app.request(
      "/discord/interactions",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"type":1}' },
      env,
    );
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe("invalid request signature");

    const bad = await postInteraction(app, env, pair, { type: DISCORD_PING }, { signature: "aa".repeat(64) });
    expect(bad.status).toBe(401);
    expect(await bad.text()).toBe("invalid request signature");

    const wrongKey = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = wrongKey.publicKeyHex;
    const mismatch = await postInteraction(app, env, pair, { type: DISCORD_PING });
    expect(mismatch.status).toBe(401);
  });

  it("answers a valid-signature PING with type 1", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;

    const res = await postInteraction(app, env, pair, { type: DISCORD_PING });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ type: 1 });
    expect(await store.listAuditLog({ action: "discord.link" })).toEqual([]);
    expect(await store.listAuditLog({ action: "pool.invite.create" })).toEqual([]);
  });

  it("rejects a validly signed but stale interaction (replay)", async () => {
    const { app, env } = makeApp({ now: () => NOW + 10 * 60 * 1000 });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;
    const res = await postInteraction(app, env, pair, { type: DISCORD_PING });
    expect(res.status).toBe(401);
  });
});

describe("/neuronpool link|invite|status", () => {
  it("parses nested /neuronpool subcommands", () => {
    expect(
      parseNeuronpoolCommand({
        name: "neuronpool",
        options: [{ name: "link", type: 1, options: [{ name: "key", type: 3, value: "sk-x" }] }],
      }),
    ).toEqual({ command: "link", options: { key: "sk-x" } });
    expect(parseNeuronpoolCommand({ name: "status", options: [{ name: "pool_id", value: "pool_1" }] })).toEqual({
      command: "status",
      options: { pool_id: "pool_1" },
    });
  });

  it("links a Discord user to an account via API key and never echoes the key", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;
    const { account, pool, plainKey } = await seedLinkedOwner(store);

    const res = await postInteraction(app, env, pair, commandPayload("link", { key: plainKey }));
    expect(res.status).toBe(200);
    const body = await json<{ type: number; data: { content: string; flags: number } }>(res);
    expect(body.type).toBe(DISCORD_CHANNEL_MESSAGE);
    expect(body.data.flags).toBe(DISCORD_EPHEMERAL);
    expect(body.data.content).toMatch(/linked/i);
    expect(body.data.content).toContain(`**${pool.name}** (\`${pool.id}\`)`);
    expect(body.data.content).not.toContain(plainKey);

    const link = await store.getDiscordLinkByUserId("discord_user_1");
    expect(link).toMatchObject({ account_id: account.id, pool_id: pool.id });
    expect(await store.getDiscordLinkByAccountId(account.id)).toMatchObject({ discord_user_id: "discord_user_1" });
    const linkedAudit = await store.listAuditLog({ action: "discord.link" });
    expect(linkedAudit).toHaveLength(1);
    expect(linkedAudit[0]).toMatchObject({
      actor_type: "account",
      actor_id: account.id,
      target_type: "discord_user",
      target_id: "discord_user_1",
    });
    expect(JSON.stringify(linkedAudit[0])).not.toContain(plainKey);
  });

  it("rejects an unknown API key without storing a link", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;

    const res = await postInteraction(app, env, pair, commandPayload("link", { key: "sk-neuronpool-nope" }));
    const body = await json<{ data: { content: string } }>(res);
    expect(body.data.content).toMatch(/not recognized/i);
    expect(body.data.content).not.toContain("sk-neuronpool-nope");
    expect(await store.getDiscordLinkByUserId("discord_user_1")).toBeNull();
    expect(await store.listAuditLog({ action: "discord.link" })).toEqual([]);
  });

  it("invite and status require a link, then return pool invite URL and status", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;
    const { pool, plainKey } = await seedLinkedOwner(store);

    const unlinked = await postInteraction(app, env, pair, commandPayload("invite"));
    expect((await json<{ data: { content: string } }>(unlinked)).data.content).toMatch(/not linked/i);

    await postInteraction(app, env, pair, commandPayload("link", { key: plainKey }));

    const inviteRes = await postInteraction(app, env, pair, commandPayload("invite"));
    const inviteBody = await json<{ data: { content: string; flags: number } }>(inviteRes);
    expect(inviteBody.data.flags).toBe(DISCORD_EPHEMERAL);
    expect(inviteBody.data.content).toContain(`/join/`);
    expect(inviteBody.data.content).toContain(pool.name);
    expect(inviteBody.data.content).toContain("(Member)");
    expect(inviteBody.data.content).toContain("Uses 0/∞");
    expect(inviteBody.data.content).toContain("Expires never");
    expect(inviteBody.data.content).toContain(`Created ${new Date(NOW).toISOString()}`);
    expect(inviteBody.data.content).not.toContain("created_at");
    expect(inviteBody.data.content).not.toContain("(member)");
    const minted = await store.listPoolInvites(pool.id);
    expect(minted).toHaveLength(1);
    expect(inviteBody.data.content).toContain(minted[0]!.code);
    const inviteAudit = await store.listAuditLog({ action: "pool.invite.create" });
    expect(inviteAudit).toHaveLength(1);
    expect(inviteAudit[0]).toMatchObject({
      actor_type: "account",
      target_type: "pool",
      target_id: pool.id,
    });
    expect(JSON.stringify(inviteAudit[0])).not.toContain(minted[0]!.code);

    const again = await postInteraction(app, env, pair, commandPayload("invite"));
    expect((await json<{ data: { content: string } }>(again)).data.content).toContain(minted[0]!.code);
    expect(await store.listPoolInvites(pool.id)).toHaveLength(1);
    expect(await store.listAuditLog({ action: "pool.invite.create" })).toHaveLength(1);

    const host: Host = {
      id: "host_discord",
      account_id: (await store.getDiscordLinkByUserId("discord_user_1"))!.account_id,
      os: "linux",
      hostname: "box-01",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    };
    await store.upsertHost(host);
    await store.addPoolHost(pool.id, host.id, NOW);

    const statusRes = await postInteraction(app, env, pair, commandPayload("status"));
    const status = (await json<{ data: { content: string } }>(statusRes)).data.content;
    expect(status).toContain(pool.name);
    expect(status).toContain("Role: Owner");
    expect(status).not.toContain("Role: owner");
    expect(status).toMatch(/Members: 1/);
    expect(status).toMatch(/Hosts online: 1 \/ 1/);
    expect(status).toContain("Split: Host keeps");
    expect(status).toContain("Public fallback: In-pool only");
    expect(status).not.toContain("prefer-pool");
    expect(status).not.toContain("Routing:");
  });

  it("reuses a live member invite with uses and expiry, and never hands out an admin one", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const pair = await ed25519Pair();
    env.DISCORD_PUBLIC_KEY = pair.publicKeyHex;
    const { account, pool, plainKey } = await seedLinkedOwner(store);
    const expiresAt = NOW + 3_600_000;
    for (const [role, code, at] of [["member", "memberlive1", NOW], ["admin", "adminlive01", NOW + 1]] as const) {
      await store.createPoolInvite({
        id: `inv_${role}_live`,
        pool_id: pool.id,
        code,
        role,
        max_uses: 5,
        uses: 2,
        expires_at: expiresAt,
        created_by: account.id,
        created_at: at,
        revoked_at: null,
      });
    }
    await postInteraction(app, env, pair, commandPayload("link", { key: plainKey }));

    const inviteRes = await postInteraction(app, env, pair, commandPayload("invite"));
    const content = (await json<{ data: { content: string } }>(inviteRes)).data.content;
    expect(content).toContain("(Member)");
    expect(content).not.toContain("adminlive01");
    expect(content).toContain("Uses 2/5");
    expect(content).toContain(`Expires ${new Date(expiresAt).toISOString()}`);
    expect(content).toContain(`Created ${new Date(NOW).toISOString()}`);
    expect(content).not.toContain("created_at");
    expect(content).toContain("/join/memberlive1");
    expect(await store.listPoolInvites(pool.id)).toHaveLength(2);
    expect(await store.listAuditLog({ action: "pool.invite.create" })).toEqual([]);
  });
});
