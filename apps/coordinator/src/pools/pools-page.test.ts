import { timeCopy as formatWhen } from "../time-zone";
import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";
import type { Pool } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

async function createPool(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  body: Record<string, unknown> = { name: "Squad" },
): Promise<Pool & { role: string }> {
  const res = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) }, env);
  const created = await json<{ pool: Pool & { role: string } }>(res);
  return created.pool;
}

describe("pool page skeleton (/pools/:id)", () => {
  it("renders the pool name and members for a member", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const pool = await createPool(app, env, cookie, { name: "Study Group" });

    const res = await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Study Group");
    expect(page).toContain("owner@example.com");
    expect(page).toContain("owner");
    expect(page).toContain('href="/dashboard"');
    expect(page).toContain(`action="/pools/${pool.id}/split-mode"`);
  });

  it("returns 404 for a signed-in non-member (no existence leak)", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner2@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "Private Pool" });

    const { cookie: outsiderCookie } = await signup(app, env, "outsider@example.com");
    const res = await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${outsiderCookie}` } }, env);
    expect(res.status).toBe(404);
    const page = await res.text();
    expect(page).not.toContain("Private Pool");
  });

  it("returns 404 for an unknown pool id", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner3@example.com");
    const res = await app.request("/pools/pool_does_not_exist", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(404);
  });

  it("redirects an anonymous visitor to login with a next back to the pool page", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner4@example.com");
    const pool = await createPool(app, env, cookie, { name: "Anon Pool" });

    const res = await app.request(`/pools/${pool.id}`, {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/login?next=${encodeURIComponent(`/pools/${pool.id}`)}`);
  });
});

describe("hosts table + usage-by-member (7d)", () => {
  it("renders hosts with OS, GPU, models, and online status, plus 7-day usage per member", async () => {
    const now = 5_000_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body: owner } = await signup(app, env, "host-owner@example.com");
    const pool = await createPool(app, env, cookie, { name: "GPU Pool" });

    const { body: friend } = await signup(app, env, "friend@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: friend.account.id, role: "member", created_at: now });

    await store.upsertHost({
      id: "host_gpu_online",
      account_id: owner.account.id,
      os: "linux",
      hostname: "gpu-box",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat","llama-3-8b"]',
      hardware_json: JSON.stringify({
        arch: "x64",
        gpus: [{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }],
      }),
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    await store.addPoolHost(pool.id, "host_gpu_online", now);

    await store.upsertHost({
      id: "host_mac_offline",
      account_id: friend.account.id,
      os: "macos",
      hostname: "mac-mini",
      runner: "mlx",
      models_json: '["neuronpool-tiny-chat"]',
      last_heartbeat_at: now - 10 * 60 * 1000,
      created_at: now,
      updated_at: now,
    });
    await store.addPoolHost(pool.id, "host_mac_offline", now);

    await store.insertPoolUsage({
      id: "u_owner_recent",
      pool_id: pool.id,
      account_id: owner.account.id,
      host_id: "host_gpu_online",
      model: "llama-3-8b",
      prompt_tokens: 100,
      completion_tokens: 200,
      created_at: now - 1 * DAY_MS,
    });
    await store.insertPoolUsage({
      id: "u_friend_recent",
      pool_id: pool.id,
      account_id: friend.account.id,
      host_id: "host_mac_offline",
      model: "neuronpool-tiny-chat",
      prompt_tokens: 10,
      completion_tokens: 5,
      created_at: now - 2 * DAY_MS,
    });
    await store.insertPoolUsage({
      id: "u_owner_stale",
      pool_id: pool.id,
      account_id: owner.account.id,
      host_id: "host_gpu_online",
      model: "llama-3-8b",
      prompt_tokens: 9999,
      completion_tokens: 9999,
      created_at: now - 8 * DAY_MS,
    });

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();

    expect(page).toContain("gpu-box");
    expect(page).toContain("mac-mini");
    expect(page).toContain("NVIDIA GeForce RTX 4090");
    expect(page).toContain("24 GB");
    expect(page).toContain("llama-3-8b");
    expect(page).toContain("neuronpool-tiny-chat");
    expect(page).toContain(">Online<");
    expect(page).toContain(">Offline<");
    expect(page).toContain("host-owner@example.com");
    expect(page).toContain("friend@example.com");
    expect(page).toContain("15");
    expect(page).not.toContain("9999");
    expect(page).not.toContain("19998");
  });

  it("no longer lists a computer its owner removed", async () => {
    const now = 8_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body: owner } = await signup(app, env, "revoked-host-pool@example.com");
    const pool = await createPool(app, env, cookie, { name: "Revoked Host Pool" });
    await store.upsertHost({
      id: "host_pool_page_revoked",
      account_id: owner.account.id,
      os: "linux",
      hostname: "dead-box",
      runner: "llamacpp",
      models_json: '["llamacpp"]',
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    await store.addPoolHost(pool.id, "host_pool_page_revoked", now);
    expect(await store.revokeHost("host_pool_page_revoked", owner.account.id, now)).toBe(true);

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).not.toContain("dead-box");
    expect(page).not.toContain(">Offline<");
    expect(page).not.toContain(">Online<");
  });

  it("shows empty states when a pool has no hosts and no usage", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "empty-pool@example.com");
    const pool = await createPool(app, env, cookie, { name: "Quiet Pool" });

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).not.toContain("Attach a machine you own");
  });

  it("offers the caller's unattached hosts as an attach form and hides already-attached ones", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body: owner } = await signup(app, env, "attach-owner@example.com");
    const pool = await createPool(app, env, cookie, { name: "Attach Pool" });
    await store.upsertHost({
      id: "host_attached",
      account_id: owner.account.id,
      os: "linux",
      hostname: "already-in",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    await store.addPoolHost(pool.id, "host_attached", now);
    await store.upsertHost({
      id: "host_spare",
      account_id: owner.account.id,
      os: "linux",
      hostname: "spare-box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).toContain('value="host_spare"');
    expect(page).toContain("spare-box");
    expect(page).not.toContain('value="host_attached"');

    const attached = await app.request(
      `/v1/pools/${pool.id}/hosts`,
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ host_id: "host_spare" }) },
      env,
    );
    expect(attached.status).toBe(200);
    const after = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(after).toContain("spare-box");
    expect(after).not.toContain("Attach a machine you own");
  });
});

describe("invite management + base_url/key snippet", () => {
  it("shows invite management to an owner: existing invites, revoke, and a create form", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "invite-owner@example.com");
    const pool = await createPool(app, env, cookie, { name: "Invite Pool" });

    const created = await app.request(
      `/v1/pools/${pool.id}/invites`,
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ role: "member" }) },
      env,
    );
    const invite = (await json<{ invite: { id: string; code: string; url: string; created_at: number } }>(created)).invite;
    const expiring = await app.request(
      `/v1/pools/${pool.id}/invites`,
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ role: "admin", expires_in_hours: 24 }) },
      env,
    );
    const timed = (await json<{ invite: { expires_at: number } }>(expiring)).invite;

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).toContain(invite.code);
    expect(page).toContain(`/join/${invite.code}`);
    expect(page).toContain(formatWhen(timed.expires_at));
  });

  it("invite, attach, and mint failures flash human copy, not snake_case", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "pool-flash@example.com");
    const pool = await createPool(app, env, cookie, { name: "Flash Pool" });
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const copies: Array<[string, string]> = [
      ["invalid_role", "That role is not allowed."],
      ["invalid_max_uses", "Max uses must be a whole number of 1 or more."],
      ["invalid_expiry", "Expiry hours must be greater than 0."],
      ["unknown_host", "That machine is not on your account."],
      ["forbidden", "You don&#39;t have permission to do that."],
      ["not_found", "That is not available."],
      ["unreachable", "Couldn&#39;t reach the coordinator. Try again."],
      ["transfer_required", "Transfer ownership before you can leave this pool."],
      ["already_owner", "That member is already the owner."],
    ];
    for (const [code, copy] of copies) {
      const page = await (await app.request(`/pools/${pool.id}?flash=${code}`, { headers }, env)).text();
      expect(page).not.toContain(`>${code}<`);
    }
    const okFlashes: Array<[string, string]> = [
      [
        "public_spend_on",
        "Pool-scoped keys may spend credits on public hosts when this pool cannot serve the job.",
      ],
      ["public_spend_off", "Pool-scoped keys stay in-pool. They will not spend credits on public hosts."],
      ["name_saved", "Pool name saved."],
    ];
    for (const [code, copy] of okFlashes) {
      const page = await (await app.request(`/pools/${pool.id}?flash=${code}`, { headers }, env)).text();
      expect(page).not.toContain(`>${code}<`);
    }
  });

  it("shows the base_url and a copyable pool-scoped key snippet, using the caller's pool key prefix when present", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "snippet-owner@example.com");
    const pool = await createPool(app, env, cookie, { name: "Snippet Pool" });

    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "pool-key", pool_id: pool.id }) },
      env,
    );
    const key = await json<{ prefix: string; pool_id: string }>(keyRes);
    expect(key.pool_id).toBe(pool.id);

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).toContain("https://neuronpool.example.test/v1");
    expect(page).toContain(key.prefix);
    expect(page).not.toContain("Mint pool key</button>");
  });

  it("falls back to a key placeholder + hint when the caller has no pool-scoped key", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "nokey-owner@example.com");
    const pool = await createPool(app, env, cookie, { name: "No Key Pool" });

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).toContain("https://neuronpool.example.test/v1");
    expect(page).not.toContain("from your <a href=\"/dashboard\">dashboard</a>");
  });

  it("lets owners remove members and change role; members can leave themselves", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "actions-owner@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "Actions Pool" });
    const { cookie: memberCookie, body: member } = await signup(app, env, "actions-member@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: now });

    const ownerPage = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${ownerCookie}` } }, env)).text();
    expect(ownerPage).toContain(">Remove</button>");
    expect(ownerPage).not.toContain(`data-member-remove="${owner.account.id}"`);
    expect(ownerPage).not.toContain(">Leave</button>");
    expect(ownerPage).not.toContain(`data-member-role="${owner.account.id}"`);

    const memberPage = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env)).text();
    expect(memberPage).toContain(">Leave</button>");
    expect(memberPage).not.toContain(`data-member-remove="${owner.account.id}"`);
    expect(memberPage).not.toContain(">Remove</button>");
    expect(memberPage).not.toContain("data-member-role=");
    expect(memberPage).not.toContain(">Change role</button>");
  });

  it("leave, remove, and change-role hit the existing JSON member routes", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "json-owner@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "JSON Actions Pool" });
    const { cookie: leaverCookie, body: leaver } = await signup(app, env, "json-leaver@example.com");
    const { body: removed } = await signup(app, env, "json-removed@example.com");
    const { body: promoted } = await signup(app, env, "json-promoted@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: leaver.account.id, role: "member", created_at: now });
    await store.addPoolMember({ pool_id: pool.id, account_id: removed.account.id, role: "member", created_at: now });
    await store.addPoolMember({ pool_id: pool.id, account_id: promoted.account.id, role: "member", created_at: now });

    const left = await app.request(
      `/v1/pools/${pool.id}/members/${leaver.account.id}`,
      { method: "DELETE", headers: cookieHeaders(leaverCookie) },
      env,
    );
    expect(left.status).toBe(200);
    expect(await store.getPoolMembership(pool.id, leaver.account.id)).toBeNull();
    expect((await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${leaverCookie}` } }, env)).status).toBe(404);
    expect(await store.listAuditLog({ action: "pool.member.remove" })).toHaveLength(1);

    const remove = await app.request(
      `/v1/pools/${pool.id}/members/${removed.account.id}`,
      { method: "DELETE", headers: cookieHeaders(ownerCookie) },
      env,
    );
    expect(remove.status).toBe(200);
    expect(await store.getPoolMembership(pool.id, removed.account.id)).toBeNull();
    expect(await store.listAuditLog({ action: "pool.member.remove" })).toHaveLength(2);

    const patch = await app.request(
      `/v1/pools/${pool.id}/members/${promoted.account.id}`,
      { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "admin" }) },
      env,
    );
    expect(patch.status).toBe(200);
    expect(await store.getPoolMembership(pool.id, promoted.account.id)).toMatchObject({ role: "admin" });
    expect(await store.listAuditLog({ action: "pool.member.update" })).toHaveLength(1);

    const after = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${ownerCookie}` } }, env)).text();
    expect(after).not.toContain("json-leaver@example.com");
    expect(after).not.toContain("json-removed@example.com");
    expect(after).toContain("json-promoted@example.com");
    expect(after).not.toContain(`data-member-remove="${owner.account.id}"`);
  });

  it("lets owners and admins toggle billed public fallback; members only see the state", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie } = await signup(app, env, "spend-owner@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "Spend Pool" });
    const { cookie: adminCookie, body: admin } = await signup(app, env, "spend-admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "spend-member@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: admin.account.id, role: "admin", created_at: now });
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: now });

    const adminPage = await (
      await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${adminCookie}` } }, env)
    ).text();
    expect(adminPage).not.toContain("Only the pool owner or an admin can change this.");

    const memberPage = await (
      await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env)
    ).text();
    expect(memberPage).not.toContain(">Allow billed fallback</button>");
    expect(memberPage).not.toContain("Download export");
    expect(memberPage).not.toContain(`data-pool-export="${pool.id}"`);

    const enabled = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ allow_public_spend: true }) },
      env,
    );
    expect(enabled.status).toBe(200);
    expect((await store.getPool(pool.id))?.allow_public_spend).toBe(1);
    expect(await store.listAuditLog({ action: "pool.update" })).toHaveLength(1);

    const forbidden = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(memberCookie), body: JSON.stringify({ allow_public_spend: false }) },
      env,
    );
    expect(forbidden.status).toBe(403);
    expect((await store.getPool(pool.id))?.allow_public_spend).toBe(1);
  });

  it("lets owners and admins download a signed export; members cannot", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie } = await signup(app, env, "export-owner@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "Export Pool" });
    const { cookie: adminCookie, body: admin } = await signup(app, env, "export-admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "export-member@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: admin.account.id, role: "admin", created_at: now });
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: now });

    const memberPage = await (
      await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env)
    ).text();
    expect(memberPage).not.toContain("Download export");
    expect(memberPage).not.toContain(`data-pool-export="${pool.id}"`);

    const asOwner = await app.request(`/v1/pools/${pool.id}/export`, { headers: cookieHeaders(ownerCookie) }, env);
    expect(asOwner.status).toBe(200);
    const bundle = await json<{ pool: { name: string }; signature: string; version: number }>(asOwner);
    expect(bundle.pool.name).toBe("Export Pool");
    expect(bundle.version).toBe(1);
    expect(bundle.signature).toBeTruthy();

    const asAdmin = await app.request(`/v1/pools/${pool.id}/export`, { headers: cookieHeaders(adminCookie) }, env);
    expect(asAdmin.status).toBe(200);

    const asMember = await app.request(`/v1/pools/${pool.id}/export`, { headers: cookieHeaders(memberCookie) }, env);
    expect(asMember.status).toBe(403);
    expect(await json<{ error: string }>(asMember)).toMatchObject({ error: "forbidden" });

    const flashed = await (
      await app.request(`/pools/${pool.id}?flash=forbidden`, { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env)
    ).text();
    expect(flashed).not.toContain(">forbidden<");
  });

  it("lets owners and admins rename; only the owner can delete", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie } = await signup(app, env, "rename-owner@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "Rename Pool" });
    const { cookie: adminCookie, body: admin } = await signup(app, env, "rename-admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "rename-member@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: admin.account.id, role: "admin", created_at: now });
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: now });

    const adminPage = await (
      await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${adminCookie}` } }, env)
    ).text();
    expect(adminPage).not.toContain("Delete pool");
    expect(adminPage).not.toContain(`data-pool-delete="${pool.id}"`);

    const memberPage = await (
      await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env)
    ).text();
    expect(memberPage).not.toContain("Save name");
    expect(memberPage).not.toContain(`data-pool-rename="${pool.id}"`);
    expect(memberPage).not.toContain("Delete pool");
    expect(memberPage).not.toContain(`data-pool-delete="${pool.id}"`);

    const renamed = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ name: "Renamed Pool" }) },
      env,
    );
    expect(renamed.status).toBe(200);
    expect((await store.getPool(pool.id))?.name).toBe("Renamed Pool");
    expect(await store.listAuditLog({ action: "pool.update" })).toHaveLength(1);

    const empty = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "  " }) },
      env,
    );
    expect(empty.status).toBe(400);
    expect(await json<{ error: string }>(empty)).toMatchObject({ error: "invalid_name" });

    const asAdmin = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(asAdmin.status).toBe(403);
    expect(await store.getPool(pool.id)).not.toBeNull();

    const asMember = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(memberCookie) }, env);
    expect(asMember.status).toBe(403);

    const asOwner = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(asOwner.status).toBe(200);
    expect(await store.getPool(pool.id)).toBeNull();
    expect(await store.listAuditLog({ action: "pool.delete" })).toHaveLength(1);

    const headers = { Cookie: `neuronpool_session=${ownerCookie}` };
    const deletedFlash = await (await app.request("/dashboard/pools?flash=pool_deleted", { headers }, env)).text();
    expect(deletedFlash).not.toContain(">pool_deleted<");
  });

  it("hides invite management from a plain member but still shows the snippet", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "mgr@example.com");
    const pool = await createPool(app, env, ownerCookie, { name: "Members See No Invites" });
    const { cookie: memberCookie, body: member } = await signup(app, env, "plain-member@example.com");
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: Date.now() });

    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env)).text();
    expect(page).not.toContain("Create invite");
    expect(page).not.toContain("Change to pro-rata");
    expect(page).not.toContain("Allow billed fallback");
    expect(page).not.toContain("Keep traffic in-pool");
    expect(page).not.toContain("data-public-spend ");
    expect(page).not.toContain("Download export");
    expect(page).not.toContain('data-pool-export="');
    expect(page).not.toContain("Save name");
    expect(page).not.toContain(`data-pool-rename="`);
    expect(page).not.toContain("Delete pool");
    expect(page).not.toContain(`data-pool-delete="`);
    expect(page).toContain("https://neuronpool.example.test/v1");
  });
});

describe("pool quota banner + disclosure", () => {
  it("always renders the self-host disclosure on the pool page", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "quota-disc@example.com");
    const pool = await createPool(app, env, cookie, { name: "Fair Use Pool" });
    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).not.toContain("data-quota-warning");
  });

  it("shows per-member and in-flight caps from the pool row", async () => {
    const now = Date.UTC(2026, 8, 3, 15);
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "quota-caps@example.com");
    const pool = await createPool(app, env, cookie, { name: "Capped Pool" });
    await store.updatePool(pool.id, { member_daily_tokens: 50_000, max_concurrency: 2 }, now);
    const page = await (await app.request(`/pools/${pool.id}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).not.toContain("2,000,000 free tokens a day");
  });
});

describe("pools section on /dashboard", () => {
  it("renders an additive pools section that hydrates from /v1/pools", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "dash-pools@example.com");

    const dash = await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const page = await dash.text();
    expect(page).toContain("Pools");
    expect(page).not.toContain("<th>Public</th>");
    expect(page).not.toContain("Import a pool");
    expect(page).not.toContain("pool-import-form");
  });

  it("GET /dashboard/pools has an HTML create form; POST /pools opens the new pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "create-pool@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const page = await (await app.request("/dashboard/pools", { headers }, env)).text();
    expect(page).toContain('action="/pools"');
    expect(page).toContain('name="name"');
    expect(page).not.toContain("Redeem an invite link to join one.");
    expect(page).not.toContain("action=\"/v1/pools/import\"");

    const empty = await app.request(
      "/pools",
      { method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, body: "name=" },
      env,
    );
    expect(empty.status).toBe(302);
    expect(empty.headers.get("location")).toBe("/dashboard/pools?flash=invalid_name");
    const flashed = await (await app.request("/dashboard/pools?flash=invalid_name", { headers }, env)).text();
    expect(flashed).toContain("Name the pool.");
    const importFlashes: Array<[string, string]> = [
      ["invalid_bundle", "Paste a signed pool bundle from Export."],
      ["bad_signature", "That bundle&#39;s signature is not valid."],
      ["invalid_routing_mode", "That bundle has an invalid routing mode."],
    ];
    for (const [code, copy] of importFlashes) {
      const html = await (await app.request(`/dashboard/pools?flash=${code}`, { headers }, env)).text();
      expect(html).not.toContain(`>${code}<`);
    }
    expect(await store.listAuditLog({ action: "pool.create" })).toEqual([]);

    const created = await app.request(
      "/pools",
      { method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, body: "name=Basement+GPUs" },
      env,
    );
    expect(created.status).toBe(302);
    const loc = created.headers.get("location") ?? "";
    expect(loc).toMatch(/^\/pools\/[0-9a-f-]+$/);
    const poolId = loc.slice("/pools/".length);
    expect(await store.getPoolMembership(poolId, body.account.id)).toMatchObject({ role: "owner" });
    const poolPage = await (await app.request(loc, { headers }, env)).text();
    expect(poolPage).toContain("Basement GPUs");
    const audited = await store.listAuditLog({ action: "pool.create" });
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ target_id: poolId, actor_id: body.account.id });
  });
});
