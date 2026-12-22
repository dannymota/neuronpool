import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openBrowser, formatUpdateOutcome, fetchHostRecommendations, formatRecommendationsHint, loginCommand, deviceLoginErrorCopy, coordinatorErrorCode, poolJoinErrorCopy, poolLeaveCopy, poolStatusErrorCopy, keysRotateErrorCopy, serveErrorCopy, serveCommand, statusErrorCopy, earningsErrorCopy, poolRoleCopy, poolSplitCopy, poolPublicSpendCopy, formatPoolHostLine, formatPoolQuotaLines, formatPoolUsageLine, formatPoolCountLines, modelsCommand, modelsPullErrorCopy, pauseCommand, poolCommand, resumeCommand, scheduleCommand, updateCommand, earningsCommand, formatEarningsTable, earningsView, formatStatusTable, statusCommand, jobStatusCopy, localTime, coordinatorCommand, keysCommand, helpText, type PoolClient, type UpdateRunner, type EarningsClient, type StatusClient } from "./cli";
import { hostRegisterCopy } from "./serve";
import { telemetryCommand } from "./telemetry";
import { EARNINGS_HOLDBACK_MS } from "@neuronpool/shared";
import type { HostConfig } from "./config";
import { ModelInUseError, ArtifactPullError } from "./models";
import type { UpdateOutcome } from "./update";

function baseCfg(overrides: Partial<HostConfig> = {}): HostConfig {
  return { apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x", ...overrides };
}

function fakeClient(overrides: Partial<PoolClient> = {}): PoolClient {
  return {
    joinPool: vi.fn(),
    poolDetail: vi.fn(),
    attachPoolHost: vi.fn(),
    detachPoolHost: vi.fn(),
    ...overrides,
  } as PoolClient;
}

afterEach(() => {
  process.exitCode = undefined;
});

function captureLogs() {
  const logs: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
    logs.push(args.map(String).join(" "));
  });
  return { logs, restore: () => spy.mockRestore() };
}

describe("pool command", () => {
  it("join redeems the code, stores poolId, and persists the config", async () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const client = fakeClient({
      joinPool: vi.fn(async () => ({ pool: { id: "pool_1", name: "Squad", role: "member" }, joined: true })),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["join", "friends-01"], cfg, client, (c) => saved.push({ ...c }));
    restore();

    expect(client.joinPool).toHaveBeenCalledWith("friends-01");
    expect(cfg.poolId).toBe("pool_1");
    expect(saved.at(-1)?.poolId).toBe("pool_1");
    expect(logs.join("\n")).toContain("Squad");
    expect(logs.join("\n")).toContain("as Member");
    expect(logs.join("\n")).not.toMatch(/\sas member\b/);
  });

  it("already-a-member join still prints the stored role in English", async () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const client = fakeClient({
      joinPool: vi.fn(async () => ({ pool: { id: "pool_1", name: "Squad", role: "admin" }, joined: false })),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["join", "friends-01"], cfg, client, (c) => saved.push({ ...c }));
    restore();

    expect(cfg.poolId).toBe("pool_1");
    expect(saved.at(-1)?.poolId).toBe("pool_1");
    expect(logs.join("\n")).toContain("already a member of pool Squad (pool_1) as Admin");
    expect(logs.join("\n")).not.toMatch(/\sas admin\b/);
    expect(logs.join("\n")).not.toContain("as Member");
  });

  it("leave clears poolId and persists the config", async () => {
    const cfg = baseCfg({ poolId: "pool_1" });
    const saved: HostConfig[] = [];
    const client = fakeClient();
    const { logs, restore } = captureLogs();

    await poolCommand(["leave"], cfg, client, (c) => saved.push({ ...c }));
    restore();

    expect(cfg.poolId).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.poolId).toBeUndefined();
    expect(logs.join("\n")).toContain("no longer answers questions from pool_1.");
  });

  it("leave prints the pool name when GET /v1/pools/:id works", async () => {
    const cfg = baseCfg({ poolId: "pool_1" });
    const saved: HostConfig[] = [];
    const client = fakeClient({
      poolDetail: vi.fn(async () => ({
        pool: { id: "pool_1", name: "Squad", role: "member" },
        members: [],
        hosts: [],
        counts: { members: 0, hosts: 0, online_hosts: 0 },
      })),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["leave"], cfg, client, (c) => saved.push({ ...c }));
    restore();

    expect(cfg.poolId).toBeUndefined();
    expect(saved[0]?.poolId).toBeUndefined();
    expect(client.poolDetail).toHaveBeenCalledWith("pool_1");
    expect(logs.join("\n")).toContain("no longer answers questions from Squad (pool_1).");
  });

  it("leave still clears the local pool when the coordinator is unreachable", async () => {
    const cfg = baseCfg({ poolId: "pool_1" });
    const saved: HostConfig[] = [];
    const client = fakeClient({
      poolDetail: vi.fn(async () => {
        throw new Error("pool 503: {\"error\":\"unavailable\"}");
      }),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["leave"], cfg, client, (c) => saved.push({ ...c }));
    restore();

    expect(cfg.poolId).toBeUndefined();
    expect(saved[0]?.poolId).toBeUndefined();
    expect(logs.join("\n")).toContain("no longer answers questions from pool_1.");
    expect(logs.join("\n")).not.toContain("unavailable");
  });

  it("status prints the pool name and its online member hosts", async () => {
    const cfg = baseCfg({ poolId: "pool_1" });
    const client = fakeClient({
      poolDetail: vi.fn(async () => ({
        pool: {
          id: "pool_1",
          name: "Squad",
          role: "owner",
          split_mode: "host_owner",
          allow_public_spend: 0,
        },
        members: [{ account_id: "acct_1", role: "owner" }],
        hosts: [
          {
            id: "host_a",
            hostname: "studio-linux",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            max_concurrency: 1,
            last_heartbeat_at: 1_700_000_000_000,
          },
          { id: "host_b", online: false },
        ],
        counts: { members: 1, hosts: 2, online_hosts: 1 },
      })),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["status"], cfg, client, () => {});
    restore();

    expect(client.poolDetail).toHaveBeenCalledWith("pool_1");
    const out = logs.join("\n");
    expect(out).toContain("Squad");
    expect(out).toContain("role   Owner");
    expect(out).toContain("split  Host keeps");
    expect(out).toContain("public In-pool only");
    expect(out).not.toContain("quota");
    expect(out).not.toContain("tokens");
    expect(out).toContain(`studio-linux  linux · llamacpp  online  job cap 1  last seen ${localTime(1_700_000_000_000)}`);
    expect(out).toContain("host_b  offline");
    expect(out).toContain("members  1");
    expect(out).toContain("hosts    1 online / 2");
    expect(out).not.toContain("members=");
    expect(out).not.toContain("online=");
    expect(out).not.toContain("online_hosts");
    expect(out).not.toContain("host_owner");
    expect(out).not.toContain("prefer-pool");
    expect(out).not.toContain("max_concurrency");
    expect(out).not.toContain("last_heartbeat_at");
  });

  it("status prints pool quota in English when GET /v1/pools/:id includes it", async () => {
    const cfg = baseCfg({ poolId: "pool_1" });
    const client = fakeClient({
      poolDetail: vi.fn(async () => ({
        pool: {
          id: "pool_1",
          name: "Squad",
          role: "owner",
          split_mode: "host_owner",
          allow_public_spend: 0,
          daily_token_quota: 1_000_000,
          member_daily_tokens: 2_000_000,
          max_concurrency: 4,
        },
        members: [{ account_id: "acct_1", role: "owner" }],
        hosts: [],
        counts: { members: 1, hosts: 0, online_hosts: 0 },
        quota: {
          used: 12_500,
          daily_token_quota: 1_000_000,
          member_daily_tokens: 2_000_000,
          max_concurrency: 4,
        },
      })),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["status"], cfg, client, () => {});
    restore();

    const out = logs.join("\n");
    expect(out).toContain("quota  12,500 of 1,000,000 free tokens today");
    expect(out).toContain("each member 2,000,000/day · 4 in-flight");
    expect(out).not.toContain("daily_token_quota");
    expect(out).not.toContain("member_daily_tokens");
    expect(out).not.toContain("max_concurrency");
  });

  it("status prints 7-day tokens when GET /v1/pools/:id includes usage", async () => {
    const cfg = baseCfg({ poolId: "pool_1" });
    const client = fakeClient({
      poolDetail: vi.fn(async () => ({
        pool: { id: "pool_1", name: "Squad", role: "owner" },
        members: [{ account_id: "acct_1", role: "owner" }],
        hosts: [],
        counts: { members: 1, hosts: 0, online_hosts: 0 },
        usage: {
          window_days: 7,
          members: [
            { total_tokens: 12_500 },
            { total_tokens: 500 },
          ],
        },
      })),
    });
    const { logs, restore } = captureLogs();

    await poolCommand(["status"], cfg, client, () => {});
    restore();

    const out = logs.join("\n");
    expect(out).toContain("tokens  13,000 · 7d");
    expect(out).not.toContain("total_tokens");
    expect(out).not.toContain("window_days");
  });

  it("pool labels match the dashboard, not stored codes", () => {
    expect(poolRoleCopy("owner")).toBe("Owner");
    expect(poolRoleCopy("admin")).toBe("Admin");
    expect(poolRoleCopy("member")).toBe("Member");
    expect(poolSplitCopy("host_owner")).toBe("Host keeps");
    expect(poolSplitCopy("pro_rata_tokens")).toBe("Pro-rata");
    expect(poolPublicSpendCopy(0)).toBe("In-pool only");
    expect(poolPublicSpendCopy(1)).toBe("Allowed");
    expect(poolLeaveCopy("pool_1", "Squad")).toBe("Squad (pool_1)");
    expect(poolLeaveCopy("pool_1", "  ")).toBe("pool_1");
    expect(poolLeaveCopy("pool_1")).toBe("pool_1");
    expect(formatPoolHostLine({ id: "host_x", online: false, revoked_at: 1 })).toBe(
      `  host_x  revoked  ${localTime(1)}`,
    );
    expect(
      formatPoolHostLine({
        id: "host_a",
        hostname: "studio-linux",
        os: "linux",
        runner: "llamacpp",
        online: true,
        max_concurrency: 2,
        last_heartbeat_at: 1_700_000_000_000,
      }),
    ).toBe(`  studio-linux  linux · llamacpp  online  job cap 2  last seen ${localTime(1_700_000_000_000)}`);
    expect(
      formatPoolHostLine({
        id: "host_a",
        hostname: "studio-linux",
        os: "linux",
        runner: "llamacpp",
        online: true,
        max_concurrency: 2,
        models: ["llama-3.1-8b", "nomic-embed"],
        last_heartbeat_at: 1_700_000_000_000,
      }),
    ).toBe(`  studio-linux  linux · llamacpp  online  job cap 2  llama-3.1-8b +1  last seen ${localTime(1_700_000_000_000)}`);
    expect(
      formatPoolHostLine({
        id: "host_a",
        hostname: "studio-linux",
        os: "linux",
        runner: "llamacpp",
        online: true,
        hardware: { gpus: [{ model: "RTX A4000", vram_gb: 16 }] },
        last_heartbeat_at: 1_700_000_000_000,
      }),
    ).toBe(`  studio-linux  linux · llamacpp  online  RTX A4000 16 GB  last seen ${localTime(1_700_000_000_000)}`);
    expect(
      formatPoolHostLine({
        id: "host_a",
        hostname: "studio-linux",
        os: "linux",
        runner: "llamacpp",
        online: true,
        hardware: null,
        arch: "x86_64",
        last_heartbeat_at: null,
      }),
    ).toBe("  studio-linux  linux · llamacpp  online  CPU-only (x86_64)  last seen never");
    expect(formatPoolHostLine({ id: "host_x", online: false, hardware: null, last_heartbeat_at: null })).toBe(
      "  host_x  offline  last seen never",
    );
    expect(formatPoolHostLine({ id: "host_b", online: false, last_heartbeat_at: null, models: [] })).toBe(
      "  host_b  offline  last seen never",
    );
    expect(formatPoolHostLine({ id: "host_c", online: true })).toBe("  host_c  online");
    expect(
      formatPoolQuotaLines({
        pool: { daily_token_quota: 1_000_000, member_daily_tokens: 2_000_000, max_concurrency: 4 },
        quota: { used: 0, daily_token_quota: 1_000_000, member_daily_tokens: 2_000_000, max_concurrency: 4 },
      }),
    ).toEqual(["quota  0 of 1,000,000 free tokens today", "       each member 2,000,000/day · 4 in-flight"]);
    expect(formatPoolQuotaLines({ pool: {} })).toEqual([]);
    expect(
      formatPoolUsageLine({
        usage: { window_days: 7, members: [{ total_tokens: 12_500 }, { total_tokens: 500 }] },
      }),
    ).toBe("tokens  13,000 · 7d");
    expect(formatPoolUsageLine({ usage: { members: [] } })).toBe("tokens  0 · 7d");
    expect(formatPoolUsageLine({})).toBeNull();
    expect(formatPoolCountLines({ members: 1, hosts: 2, online_hosts: 1 })).toEqual([
      "members  1",
      "hosts    1 online / 2",
    ]);
    expect(formatPoolCountLines({ members: 1_250, hosts: 0, online_hosts: 0 })).toEqual([
      "members  1,250",
      "hosts    0 online / 0",
    ]);
  });

  it("status without a pool prompts the user to join", async () => {
    const cfg = baseCfg();
    const client = fakeClient({ pools: vi.fn(async () => ({ pools: [] })) });
    const { logs, restore } = captureLogs();

    await poolCommand(["status"], cfg, client, () => {});
    restore();

    expect(client.poolDetail).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("pool join");
  });

  it("join errors print English, not the stored code", async () => {
    expect(coordinatorErrorCode(new Error('join 410: {"error":"invite_revoked"}'))).toBe("invite_revoked");
    expect(poolJoinErrorCopy("invite_revoked")).toContain("turned off");
    expect(poolJoinErrorCopy("invite_expired")).toContain("expired");
    expect(poolJoinErrorCopy("invite_used_up")).toContain("used up");
    expect(poolJoinErrorCopy("invalid_code")).toContain("don't recognize");
    expect(poolJoinErrorCopy("unauthorized")).toContain("neuronpool login");
    expect(poolJoinErrorCopy("nope_code")).toBe("We couldn't join that pool. Check the invite code and try again.");
    expect(poolJoinErrorCopy("nope_code")).not.toContain("nope_code");

    const cases = ["invite_revoked", "invite_expired", "invalid_code", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg();
      const saved: HostConfig[] = [];
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        poolCommand(
          ["join", "dead-code"],
          cfg,
          fakeClient({
            joinPool: vi.fn(async () => {
              throw new Error(`join 410: ${JSON.stringify({ error: code })}`);
            }),
          }),
          (c) => saved.push({ ...c }),
        ),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(saved).toEqual([]);
      expect(cfg.poolId).toBeUndefined();
      expect(err.join("\n")).toBe(poolJoinErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
    }
  });

  it("status errors print English, not the stored code", async () => {
    expect(poolStatusErrorCopy("not_found")).toContain("pool join");
    expect(poolStatusErrorCopy("nope_code")).toBe("We couldn't load your pool. Try again.");
    expect(poolStatusErrorCopy("nope_code")).not.toContain("nope_code");

    const cfg = baseCfg({ poolId: "pool_gone" });
    const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
      throw new Error(`exit ${status}`);
    }) as typeof process.exit);
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    const { restore } = captureLogs();
    await expect(
      poolCommand(
        ["status"],
        cfg,
        fakeClient({
          poolDetail: vi.fn(async () => {
            throw new Error('pool 404: {"error":"not_found"}');
          }),
        }),
      ),
    ).rejects.toThrow(/exit 1/);
    restore();
    exit.mockRestore();
    errSpy.mockRestore();
    expect(err.join("\n")).toBe(poolStatusErrorCopy("not_found"));
    expect(err.join("\n")).not.toContain("not_found");
  });
});

describe("coordinator switch", () => {
  const signedIn = () => baseCfg({ apiUrl: "https://one.test", hostId: "host_one", poolId: "pool_one", hostname: "box" });

  it("leaves the sign-in, computer and pool of the old server behind", () => {
    const cfg = signedIn();
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    coordinatorCommand(["switch", "https://two.test/"], cfg, (c) => saved.push({ ...c }));
    restore();
    expect(saved).toEqual([{ apiUrl: "https://two.test", hostname: "box" }]);
    expect(logs.join("\n")).toContain("two.test");
    expect(logs.join("\n")).toContain("neuronpool login");
  });

  it("keeps the sign-in when the server stays the same", () => {
    const cfg = signedIn();
    const { restore } = captureLogs();
    coordinatorCommand(["switch", "https://one.test/"], cfg, () => {});
    restore();
    expect(cfg).toEqual(signedIn());
  });

  it("takes only web addresses", () => {
    for (const url of ["ftp://two.test", "two", "file:///etc/hosts", "https://", "https://me:secret@two.test"]) {
      const cfg = signedIn();
      const logs: string[] = [];
      const said = vi.spyOn(console, "error").mockImplementation((line) => void logs.push(String(line)));
      coordinatorCommand(["switch", url], cfg, () => {
        throw new Error("saved");
      });
      said.mockRestore();
      expect(logs.join("\n")).toContain(`"${url}" isn't a server address`);
      expect(cfg).toEqual(signedIn());
    }
  });

  it("names the host by hostname when register returns it", () => {
    expect(hostRegisterCopy("studio-linux", "host_1")).toBe("studio-linux");
    expect(hostRegisterCopy("  ", "host_1")).toBe("host_1");
    expect(hostRegisterCopy(null, "host_1")).toBe("host_1");
  });
});

describe("help text", () => {
  it("lists every flag the commands parse (install.sh and the runbook rely on them)", () => {
    const help = helpText("https://api.example");
    for (const needle of [
      "login --no-browser",
      "login --token ht-neuronpool-...",
      "login --api <url>",
      "pool join <code>",
      "keys rotate [--host-id <id>]",
      "serve --verifier",
      "Server: https://api.example",
    ]) {
      expect(help).toContain(needle);
    }
  });
});

describe("serve register errors", () => {
  it("prints English, not JSON", async () => {
    expect(serveErrorCopy("host_revoked")).toContain("removed from your account");
    expect(serveErrorCopy("not_pool_member")).toContain("pool join");
    expect(serveErrorCopy("invalid_runtime")).toContain("model program");
    expect(serveErrorCopy("nope_code")).toBe("We couldn't add this computer. Try again.");
    expect(serveErrorCopy("nope_code")).not.toContain("nope_code");

    const cases = ["host_revoked", "not_pool_member", "invalid_runtime", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg();
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      await expect(
        serveCommand(cfg, {}, async () => {
          throw new Error(`register 403: ${JSON.stringify({ error: code })}`);
        }),
      ).rejects.toThrow(/exit 1/);
      exit.mockRestore();
      errSpy.mockRestore();
      expect(err.join("\n")).toBe(serveErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
      expect(err.join("\n")).not.toContain("register 403");
    }
  });

  it("prints English when the coordinator is unreachable", async () => {
    const cfg = baseCfg();
    const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
      throw new Error(`exit ${status}`);
    }) as typeof process.exit);
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    await expect(
      serveCommand(cfg, {}, async () => {
        throw new Error("fetch failed");
      }),
    ).rejects.toThrow(/exit 1/);
    exit.mockRestore();
    errSpy.mockRestore();
    expect(err.join("\n")).toContain("couldn't reach NeuronPool");
    expect(err.join("\n")).not.toContain("fetch failed");
  });

  it("keeps English throws from the serve path", async () => {
    const cfg = baseCfg();
    const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
      throw new Error(`exit ${status}`);
    }) as typeof process.exit);
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    await expect(
      serveCommand(cfg, {}, async () => {
        throw new Error("Sign in first. Run: neuronpool login");
      }),
    ).rejects.toThrow(/exit 1/);
    exit.mockRestore();
    errSpy.mockRestore();
    expect(err.join("\n")).toContain("neuronpool login");
    expect(err.join("\n")).not.toContain("We couldn't add this computer. Try again.");
  });
});

describe("keys rotate", () => {
  const nothingWaiting = { nextKeys: () => null, saveNextKeys: () => {}, forgetNextKeys: () => {} };
  const previous = {
    signPub: "oldsign",
    signPriv: new Uint8Array(32).fill(1),
    sealPub: "oldseal",
    sealPriv: new Uint8Array(32).fill(2),
  };
  const next = {
    signPub: "newsign",
    signPriv: new Uint8Array(32).fill(3),
    sealPub: "newseal",
    sealPriv: new Uint8Array(32).fill(4),
  };

  it("posts the handover and persists new keys only on success", async () => {
    const cfg = baseCfg({ hostId: "host_keep" });
    const persisted: unknown[] = [];
    const rotateHostKeys = vi.fn(async () => ({
      ok: true,
      host: { id: "host_keep", sign_pubkey: "newsign", seal_pubkey: "newseal", prev_key_valid_until: 99 },
    }));
    const { logs, restore } = captureLogs();
    await keysCommand(["rotate"], cfg, { rotateHostKeys }, {
      loadKeys: () => previous,
      generateKeys: () => next,
      persistKeys: (k) => persisted.push(k),
      ...nothingWaiting,
    });
    restore();
    expect(rotateHostKeys).toHaveBeenCalledWith(
      expect.objectContaining({
        host_id: "host_keep",
        sign_pubkey: "newsign",
        seal_pubkey: "newseal",
        handover_sig: expect.any(String),
      }),
    );
    expect(persisted).toEqual([next]);
    expect(logs.join("\n")).toContain("new keys");
  });

  it("does not persist when the coordinator rejects the rotation", async () => {
    const cfg = baseCfg({ hostId: "host_keep" });
    const persisted: unknown[] = [];
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      keysCommand(["rotate"], cfg, { rotateHostKeys: async () => { throw new Error("rotate 400"); } }, {
        loadKeys: () => previous,
        generateKeys: () => next,
        persistKeys: (k) => persisted.push(k),
        ...nothingWaiting,
      }),
    ).rejects.toThrow(/exit 1/);
    expect(persisted).toEqual([]);
    exit.mockRestore();
    errSpy.mockRestore();
  });

  it("rotate errors print English, not the stored code", async () => {
    expect(keysRotateErrorCopy("host_revoked")).toContain("removed from your account");
    expect(keysRotateErrorCopy("bad_signature")).toContain("not accepted");
    expect(keysRotateErrorCopy("unknown_host")).toContain("serve");
    expect(keysRotateErrorCopy("nope_code")).toBe("We couldn't replace this computer's keys. Try again.");
    expect(keysRotateErrorCopy("nope_code")).not.toContain("nope_code");

    const cases = ["host_revoked", "bad_signature", "unknown_host", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg({ hostId: "host_keep" });
      const persisted: unknown[] = [];
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        keysCommand(
          ["rotate"],
          cfg,
          {
            rotateHostKeys: async () => {
              throw new Error(`rotate 403: ${JSON.stringify({ error: code })}`);
            },
          },
          {
            loadKeys: () => previous,
            generateKeys: () => next,
            persistKeys: (k) => persisted.push(k),
            ...nothingWaiting,
          },
        ),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(persisted).toEqual([]);
      expect(err.join("\n")).toBe(keysRotateErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
    }
  });
});

describe("update command (opt-out + pinning)", () => {
  it("--pin <version> stores the pin and persists the config without running an update", async () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const run = vi.fn<UpdateRunner>();
    const { logs, restore } = captureLogs();

    await updateCommand(["--pin", "0.2.0"], cfg, run, (c) => saved.push({ ...c }));
    restore();

    expect(run).not.toHaveBeenCalled();
    expect(cfg.pinnedVersion).toBe("0.2.0");
    expect(saved.at(-1)?.pinnedVersion).toBe("0.2.0");
    expect(logs.join("\n")).toContain("Pinned to 0.2.0");
  });

  it("--unpin clears the pin and persists the config", async () => {
    const cfg = baseCfg({ pinnedVersion: "0.2.0" });
    const saved: HostConfig[] = [];
    const run = vi.fn<UpdateRunner>();
    const { logs, restore } = captureLogs();

    await updateCommand(["--unpin"], cfg, run, (c) => saved.push({ ...c }));
    restore();

    expect(run).not.toHaveBeenCalled();
    expect(cfg.pinnedVersion).toBeUndefined();
    expect(saved.at(-1)?.pinnedVersion).toBeUndefined();
    expect(logs.join("\n")).toContain("Unpinned");
  });

  it("runs the updater on demand and prints the outcome", async () => {
    const cfg = baseCfg();
    const run = vi.fn<UpdateRunner>(async () => ({ status: "updated", version: "0.3.0" }) as UpdateOutcome);
    const { logs, restore } = captureLogs();

    await updateCommand([], cfg, run, () => {});
    restore();

    expect(run).toHaveBeenCalledWith(cfg, { onDemand: true, check: false });
    expect(logs.join("\n")).toContain("Updated to 0.3.0");
  });

  it("--check requests a dry-run", async () => {
    const cfg = baseCfg();
    const run = vi.fn<UpdateRunner>(async () => ({ status: "would_update", version: "0.3.0" }) as UpdateOutcome);
    const { restore } = captureLogs();

    await updateCommand(["--check"], cfg, run, () => {});
    restore();

    expect(run).toHaveBeenCalledWith(cfg, { onDemand: true, check: true });
  });
});

describe("formatUpdateOutcome", () => {
  it("renders each outcome status", () => {
    expect(formatUpdateOutcome({ status: "updated", version: "0.3.0" })).toContain("Updated to 0.3.0");
    expect(formatUpdateOutcome({ status: "would_update", version: "0.3.0" })).toContain("update available");
    expect(formatUpdateOutcome({ status: "no_release" })).toContain("No newer version");
    expect(formatUpdateOutcome({ status: "error", message: "boom" })).toContain("try again later");
    expect(formatUpdateOutcome({ status: "error", message: "boom" })).not.toContain("boom");
  });

  it("prints English update errors instead of coded messages", () => {
    expect(formatUpdateOutcome({ status: "error", message: "fetch failed" })).toContain(
      "couldn't reach NeuronPool",
    );
    expect(formatUpdateOutcome({ status: "error", message: "fetch failed" })).not.toContain("fetch failed");
    expect(formatUpdateOutcome({ status: "error", message: "releases/latest 503" })).toContain(
      "couldn't fetch the latest release",
    );
    expect(formatUpdateOutcome({ status: "error", message: "releases/latest 503" })).not.toContain("releases/latest");
    expect(formatUpdateOutcome({ status: "error", message: "download 503" })).toContain("the release download failed");
    expect(formatUpdateOutcome({ status: "error", message: "download 503" })).not.toContain("download 503");
    expect(formatUpdateOutcome({ status: "error", message: "EACCES: permission denied" })).toContain(
      "permission denied",
    );
  });

  it("prints English skip reasons instead of codes", () => {
    expect(formatUpdateOutcome({ status: "skipped", reason: "pinned", version: "0.4.0" })).toContain(
      "0.4.0 is available",
    );
    expect(formatUpdateOutcome({ status: "skipped", reason: "opt_out" })).toContain("automatic updates are off");
    expect(formatUpdateOutcome({ status: "skipped", reason: "up_to_date", version: "0.3.0" })).toBe(
      "up to date (0.3.0)",
    );
    expect(formatUpdateOutcome({ status: "skipped", reason: "not_in_cohort", version: "0.4.0" })).toContain(
      "reaches this computer soon",
    );
    expect(formatUpdateOutcome({ status: "skipped", reason: "no_payload", version: "0.4.0" })).toContain(
      "no download for this kind of computer",
    );
    expect(formatUpdateOutcome({ status: "skipped", reason: "mystery_code" })).toBe("up to date");
    const skipped = [
      formatUpdateOutcome({ status: "skipped", reason: "opt_out" }),
      formatUpdateOutcome({ status: "skipped", reason: "not_in_cohort", version: "0.4.0" }),
      formatUpdateOutcome({ status: "skipped", reason: "no_payload", version: "0.4.0" }),
      formatUpdateOutcome({ status: "skipped", reason: "mystery_code" }),
    ].join("\n");
    expect(skipped).not.toContain("opt_out");
    expect(skipped).not.toContain("not_in_cohort");
    expect(skipped).not.toContain("no_payload");
    expect(skipped).not.toContain("mystery_code");
  });

  it("prints English verify failures instead of codes", () => {
    const cosign = formatUpdateOutcome({ status: "verify_failed", version: "0.3.0", reason: "cosign_identity" });
    expect(cosign).toContain("did not pass its safety check");
    expect(cosign).toContain("cosign identity");
    expect(cosign).not.toContain("cosign_identity");

    const hash = formatUpdateOutcome({
      status: "verify_failed",
      version: "0.3.0",
      reason: "sha256_mismatch",
      detail: "deadbeef != cafe",
    });
    expect(hash).toContain("did not match the signed hash");
    expect(hash).toContain("deadbeef != cafe");
    expect(hash).not.toContain("sha256_mismatch");

    const rekor = formatUpdateOutcome({
      status: "verify_failed",
      version: "0.3.0",
      reason: "rekor",
      detail: "not_found",
    });
    expect(rekor).toContain("Rekor");
    expect(rekor).toContain("no Rekor entry was found");
    expect(rekor).not.toContain("not_found");

    const unknownDetail = formatUpdateOutcome({
      status: "verify_failed",
      version: "0.3.0",
      reason: "manifest_signature",
      detail: "weird_code",
    });
    expect(unknownDetail).toContain("manifest signature did not verify");
    expect(unknownDetail).not.toContain("weird_code");
  });
});

describe("doctor demand hint", () => {
  it("formats placement recommendations for the CLI", () => {
    expect(formatRecommendationsHint([])).toEqual(["No model in short supply fits this computer."]);
    expect(
      formatRecommendationsHint([{ model: "llama-3.1-8b-instruct", unmet: 7, min_ram_gb: 8 }]),
    ).toEqual(["recommend: llama-3.1-8b-instruct (7 requests not served, min 8 GB RAM)"]);
    expect(formatRecommendationsHint([{ model: "tiny", unmet: 1, min_ram_gb: null }])).toEqual([
      "recommend: tiny (1 request not served)",
    ]);
    expect(formatRecommendationsHint([{ model: "tiny", unmet: 1, min_ram_gb: null }]).join("\n")).not.toContain("unmet");
  });

  it("fetches GET /v1/host/recommendations with the host token", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:1/v1/host/recommendations?host_id=host_1");
      expect(init?.headers).toMatchObject({ Authorization: "Bearer ht-neuronpool-x" });
      return new Response(
        JSON.stringify({
          recommendations: [{ model: "llama-3.1-8b-instruct", unmet: 4, min_ram_gb: 8, score: 4 }],
        }),
        { status: 200 },
      );
    });
    const recs = await fetchHostRecommendations(baseCfg({ hostId: "host_1" }), fetchImpl as typeof fetch);
    expect(recs[0]?.model).toBe("llama-3.1-8b-instruct");
  });
});

describe("schedule / pause commands", () => {
  it("schedule add validates the spec, persists it, and prints the list", async () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    await scheduleCommand(["add", "mon-fri 22:00-08:00"], cfg, (c) => saved.push({ ...c, schedule: c.schedule ? { ...c.schedule, windows: [...c.schedule.windows] } : undefined }));
    restore();
    expect(cfg.schedule?.windows).toEqual(["mon-fri 22:00-08:00"]);
    expect(saved.at(-1)?.schedule?.windows).toEqual(["mon-fri 22:00-08:00"]);
    expect(logs.join("\n")).toContain("mon-fri 22:00-08:00");
    expect(logs.join("\n")).toMatch(/1\.\s+mon-fri 22:00-08:00/);
  });

  it("schedule list prints configured windows", async () => {
    const cfg = baseCfg({ schedule: { windows: ["sat,sun 00:00-24:00"] } });
    const { logs, restore } = captureLogs();
    await scheduleCommand(["list"], cfg, () => {});
    restore();
    expect(logs.join("\n")).toContain("sat,sun 00:00-24:00");
  });

  it("schedule rm removes a window by index", async () => {
    const cfg = baseCfg({ schedule: { windows: ["mon-fri 22:00-08:00", "sat,sun 00:00-24:00"] } });
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    await scheduleCommand(["rm", "1"], cfg, (c) => saved.push({ ...c, schedule: c.schedule ? { ...c.schedule, windows: [...c.schedule.windows] } : undefined }));
    restore();
    expect(cfg.schedule?.windows).toEqual(["sat,sun 00:00-24:00"]);
    expect(logs.join("\n")).toContain("removed");
  });

  it("pause and resume flip schedule.paused", async () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    pauseCommand(cfg, (c) => saved.push({ ...c, schedule: { ...c.schedule!, windows: [...(c.schedule?.windows ?? [])] } }));
    expect(cfg.schedule?.paused).toBe(true);
    await resumeCommand(cfg, (c) => saved.push({ ...c, schedule: { ...c.schedule!, windows: [...(c.schedule?.windows ?? [])] } }));
    restore();
    expect(cfg.schedule?.paused).toBe(false);
    expect(logs.join("\n")).toMatch(/Paused/);
    expect(logs.join("\n")).toMatch(/takes questions again/);
  });
});

describe("models command", () => {
  it("list prints installed vs catalog rows", async () => {
    const cfg = baseCfg();
    const { logs, restore } = captureLogs();
    await modelsCommand(["list"], cfg, () => {}, {
      list: async () => [
        { id: "llama-3.2-1b-instruct", status: "installed", size: 28 },
        { id: "qwen2.5-7b-instruct", status: "catalog", size: null },
      ],
    });
    restore();
    const out = logs.join("\n");
    expect(out).toContain("llama-3.2-1b-instruct");
    expect(out).toContain("installed");
    expect(out).toContain("qwen2.5-7b-instruct");
    expect(out).toContain("catalog");
  });

  it("list prints English when the catalog is unreachable, not catalog 503", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    fs.writeFileSync(path.join(dir, "llama-3.2-1b-instruct.gguf"), "gguf");
    const cfg = baseCfg();
    const { logs, restore } = captureLogs();
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    await modelsCommand(["list"], cfg, () => {}, {
      modelsDir: dir,
      fetch: async () => new Response("nope", { status: 503 }),
    });
    restore();
    errSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(logs.join("\n")).toContain("llama-3.2-1b-instruct");
    expect(logs.join("\n")).toContain("installed");
    expect(logs.join("\n")).not.toContain("catalog 503");
    expect(err.join("\n")).toBe("We couldn't load the list of models. Try again.");
    expect(err.join("\n")).not.toContain("catalog 503");
  });

  it("list says no models installed when the catalog is down and disk is empty", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    const cfg = baseCfg();
    const { logs, restore } = captureLogs();
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    await modelsCommand(["list"], cfg, () => {}, {
      modelsDir: dir,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    restore();
    errSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(logs.join("\n")).toBe("no models installed");
    expect(logs.join("\n")).not.toContain("catalog");
    expect(err.join("\n")).toMatch(/^We couldn't reach NeuronPool at [^ ]+\. Check your internet connection and try again\.$/);
  });

  it("pull persists the advertised model list", async () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    await modelsCommand(["pull", "llama-3.2-1b-instruct"], cfg, (c) => saved.push({ ...c, models: c.models ? [...c.models] : undefined }), {
      pull: async (c, id) => {
        c.models = [...(c.models ?? []), id];
        return { modelId: id, path: "/tmp/llama-3.2-1b-instruct.gguf", sha256: "abc", size: 28 };
      },
    });
    restore();
    expect(saved.at(-1)?.models).toEqual(["llama-3.2-1b-instruct"]);
    expect(logs.join("\n")).toContain("pulled llama-3.2-1b-instruct");
  });

  it("rm persists the removal", async () => {
    const cfg = baseCfg({ models: ["llama-3.2-1b-instruct", "keep-me"] });
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    await modelsCommand(["rm", "llama-3.2-1b-instruct"], cfg, (c) => saved.push({ ...c, models: c.models ? [...c.models] : undefined }), {
      rm: async (c, id) => {
        c.models = (c.models ?? []).filter((m) => m !== id);
      },
    });
    restore();
    expect(saved.at(-1)?.models).toEqual(["keep-me"]);
    expect(logs.join("\n")).toContain("removed llama-3.2-1b-instruct");
  });

  it("rm exits non-zero when the runner still has the model loaded", async () => {
    const cfg = baseCfg({ models: ["llama-3.2-1b-instruct"] });
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    const { restore } = captureLogs();
    await expect(
      modelsCommand(["rm", "llama-3.2-1b-instruct"], cfg, () => {}, {
        rm: async () => {
          throw new ModelInUseError("llama-3.2-1b-instruct");
        },
      }),
    ).rejects.toThrow(/exit 1/);
    restore();
    errSpy.mockRestore();
    exit.mockRestore();
    expect(err.join("\n")).toMatch(/loaded by running runner/);
  });

  it("pull errors print English, not the stored code", async () => {
    expect(modelsPullErrorCopy("not_found")).toContain("server's list");
    expect(modelsPullErrorCopy("unauthorized")).toContain("neuronpool login");
    expect(modelsPullErrorCopy("sha256_mismatch")).toContain("damaged");
    expect(modelsPullErrorCopy("empty_body")).toContain("empty");
    expect(modelsPullErrorCopy("nope_code")).toBe("could not pull that model");
    expect(modelsPullErrorCopy("nope_code")).not.toContain("nope_code");
    expect(modelsPullErrorCopy("Sign in first. Run: neuronpool login")).toContain("neuronpool login");
    expect(modelsPullErrorCopy("artifacts 503")).toBe("couldn't fetch that model from the catalog");
    expect(modelsPullErrorCopy("artifacts 503")).not.toContain("artifacts");
    expect(modelsPullErrorCopy("catalog 503")).toBe("We couldn't load the list of models. Try again.");
    expect(modelsPullErrorCopy("catalog 503")).not.toContain("catalog 503");
    expect(modelsPullErrorCopy("download 503")).toBe("the model download failed");
    expect(modelsPullErrorCopy("download 503")).not.toContain("download 503");

    const cases = ["not_found", "sha256_mismatch", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg();
      const saved: HostConfig[] = [];
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        modelsCommand(["pull", "missing-model"], cfg, (c) => saved.push({ ...c }), {
          pull: async () => {
            throw new ArtifactPullError(code);
          },
        }),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(saved).toEqual([]);
      expect(err.join("\n")).toBe(modelsPullErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
    }
  });

  it("pull network errors print English, not the fetch dump", async () => {
    const cfg = baseCfg();
    const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
      throw new Error(`exit ${status}`);
    }) as typeof process.exit);
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    const { restore } = captureLogs();
    await expect(
      modelsCommand(["pull", "llama-3.2-1b-instruct"], cfg, () => {}, {
        pull: async () => {
          throw new Error("fetch failed");
        },
      }),
    ).rejects.toThrow(/exit 1/);
    restore();
    exit.mockRestore();
    errSpy.mockRestore();
    expect(err.join("\n")).toContain("couldn't reach NeuronPool");
    expect(err.join("\n")).not.toContain("fetch failed");
  });
});

describe("login command", () => {
  it("--no-browser prints the URL but never launches a browser", async () => {
    const cfg = baseCfg({ hostToken: undefined });
    const opened: string[] = [];
    const { logs, restore } = captureLogs();
    await loginCommand(["--no-browser"], cfg, {
      save: () => {},
      openBrowser: (url) => opened.push(url),
      sleep: async () => {},
      createKeys: () => ({ signPub: "sign-pub" }),
      client: {
        requestDeviceCode: async () => ({
          device_code: "dc",
          user_code: "WXYZ2345",
          verification_uri: "https://neuronpool.example.test/device",
          verification_uri_complete: "https://neuronpool.example.test/device?user_code=WXYZ2345",
          expires_in: 900,
          interval: 0,
        }),
        pollDeviceToken: async () => ({ access_token: "ht-neuronpool-nobrowser" }),
      },
    });
    restore();
    expect(opened).toEqual([]);
    expect(logs.join("\n")).toContain("https://neuronpool.example.test/device?user_code=WXYZ2345");
  });

  it("doesn't try to open a browser on headless Linux (SSH to a GPU box)", () => {
    expect(openBrowser("https://x.test/device", {}, "linux")).toBe(false);
  });

  it("opens web pages only", () => {
    for (const url of ["file:///etc/hosts", "calc.exe", "ms-settings:privacy", "javascript:alert(1)", ""]) for (const platform of ["win32", "darwin"] as const) expect(openBrowser(url, {}, platform), url).toBe(false);
  });

  it("device flow prints the URL+code, opens the browser, polls, and stores the host token", async () => {
    const cfg = baseCfg({ hostToken: undefined });
    const saved: HostConfig[] = [];
    const opened: string[] = [];
    let polls = 0;
    const { logs, restore } = captureLogs();

    await loginCommand([], cfg, {
      save: (c) => saved.push({ ...c }),
      openBrowser: (url) => opened.push(url),
      sleep: async () => {},
      createKeys: () => ({ signPub: "sign-pub" }),
      client: {
        requestDeviceCode: async () => ({
          device_code: "dc-plain",
          user_code: "ABCD2345",
          verification_uri: "https://neuronpool.example.test/device",
          verification_uri_complete: "https://neuronpool.example.test/device?user_code=ABCD2345",
          expires_in: 900,
          interval: 0,
        }),
        pollDeviceToken: async () => {
          polls += 1;
          if (polls === 1) return { error: "authorization_pending" };
          return { access_token: "ht-neuronpool-fromdevice" };
        },
      },
    });
    restore();

    expect(opened).toEqual(["https://neuronpool.example.test/device?user_code=ABCD2345"]);
    expect(logs.join("\n")).toContain("ABCD2345");
    expect(logs.join("\n")).toContain("https://neuronpool.example.test/device?user_code=ABCD2345");
    expect(logs.join("\n")).toContain("Signed in to");
    expect(logs.join("\n")).toContain("Start sharing with: neuronpool serve");
    expect(cfg.hostToken).toBe("ht-neuronpool-fromdevice");
    expect(saved.at(-1)?.hostToken).toBe("ht-neuronpool-fromdevice");
    expect(polls).toBe(2);
  });

  it("--token keeps the paste path", async () => {
    const cfg = baseCfg({ hostToken: undefined });
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();

    await loginCommand(["--token", "ht-neuronpool-pasted"], cfg, {
      save: (c) => saved.push({ ...c }),
      createKeys: () => ({ signPub: "sign-pub" }),
      hosts: async () => ({ account: { email: "someone@example.com" } }),
    });
    restore();

    expect(cfg.hostToken).toBe("ht-neuronpool-pasted");
    expect(saved.at(-1)?.hostToken).toBe("ht-neuronpool-pasted");
    expect(logs.join("\n")).toContain("Signed in to");
  });

  it("device poll errors print English, not the stored code", async () => {
    expect(deviceLoginErrorCopy("expired_token")).toBe("That code has expired. Run neuronpool login again.");
    expect(deviceLoginErrorCopy("rate_limited")).toContain("Too many tries");
    expect(deviceLoginErrorCopy("invalid_grant")).toContain("That code is not valid");
    expect(deviceLoginErrorCopy("unknown_oauth")).toBe("We couldn't sign you in. Run neuronpool login again.");
    expect(deviceLoginErrorCopy("unknown_oauth")).not.toContain("unknown_oauth");

    const cases = ["rate_limited", "invalid_grant", "expired_token", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg({ hostToken: undefined });
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        loginCommand([], cfg, {
          sleep: async () => {},
          openBrowser: () => {},
          client: {
            requestDeviceCode: async () => ({
              device_code: "dc-plain",
              user_code: "ABCD2345",
              verification_uri: "https://neuronpool.example.test/device",
              verification_uri_complete: "https://neuronpool.example.test/device?user_code=ABCD2345",
              expires_in: 900,
              interval: 0,
            }),
            pollDeviceToken: async () => ({ error: code }),
          },
        }),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(err.join("\n")).toBe(deviceLoginErrorCopy(code === "rate_limited" ? "expired_token" : code));
      expect(err.join("\n")).not.toContain(code);
    }
  });

  it("device code issuance errors print English, not JSON", async () => {
    const cases = ["rate_limited", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg({ hostToken: undefined });
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        loginCommand([], cfg, {
          sleep: async () => {},
          openBrowser: () => {},
          client: {
            requestDeviceCode: async () => {
              throw new Error(`device code 429: ${JSON.stringify({ error: code })}`);
            },
            pollDeviceToken: async () => {
              throw new Error("should not poll");
            },
          },
        }),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(err.join("\n")).toBe(deviceLoginErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
      expect(err.join("\n")).not.toContain("device code 429");
    }

    const cfg = baseCfg({ hostToken: undefined });
    const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
      throw new Error(`exit ${status}`);
    }) as typeof process.exit);
    const err: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      err.push(args.map(String).join(" "));
    });
    const { restore } = captureLogs();
    await expect(
      loginCommand([], cfg, {
        sleep: async () => {},
        openBrowser: () => {},
        client: {
          requestDeviceCode: async () => {
            throw new Error("fetch failed");
          },
          pollDeviceToken: async () => {
            throw new Error("should not poll");
          },
        },
      }),
    ).rejects.toThrow(/exit 1/);
    restore();
    exit.mockRestore();
    errSpy.mockRestore();
    expect(err.join("\n")).toContain("couldn't reach NeuronPool");
    expect(err.join("\n")).not.toContain("fetch failed");
  });
});

const NOW = 1_700_000_000_000;

function sampleServed() {
  return {
    window: { since: NOW - EARNINGS_HOLDBACK_MS, until: NOW },
    totals: { jobs: 3, total_tokens: 49, earned_microusd: 750_000 },
    jobs: [
      { id: "job_1", host_id: "h1", model: "llama-3.2-1b-instruct", completed_at: NOW - 86_400_000, total_tokens: 30, earned_microusd: 500_000, pool: false },
      { id: "job_2", host_id: "h1", model: "llama-3.2-1b-instruct", completed_at: NOW - 2 * 86_400_000, total_tokens: 12, earned_microusd: 250_000, pool: false },
      { id: "job_3", host_id: "h1", model: "llama-3.2-1b-instruct", completed_at: NOW - 3 * 86_400_000, total_tokens: 7, earned_microusd: 0, pool: true },
    ],
  };
}

function fakeEarningsClient(overrides: Partial<EarningsClient> = {}): EarningsClient {
  return {
    getBalance: vi.fn(async () => ({
      credits_microusd: 5_000_000,
      host_earnings_microusd: 12_500_000,
      host_held_microusd: 1_250_000,
    })),
    getHostEarnings: vi.fn(async () => sampleServed()),
    ...overrides,
  };
}

describe("earnings command", () => {
  it("job status labels match the dashboard usage table", () => {
    expect(jobStatusCopy("queued")).toBe("Queued");
    expect(jobStatusCopy("leased")).toBe("Leased");
    expect(jobStatusCopy("running")).toBe("Running");
    expect(jobStatusCopy("completed")).toBe("Completed");
    expect(jobStatusCopy("failed")).toBe("Failed");
    expect(jobStatusCopy("expired")).toBe("Expired");
    expect(jobStatusCopy("nope")).toBe("nope");
  });

  it("prints total, released vs held, and the jobs this host served (not buyer spend)", async () => {
    const cfg = baseCfg();
    const client = fakeEarningsClient();
    const { logs, restore } = captureLogs();

    await earningsCommand([], cfg, client, () => NOW);
    restore();

    expect(client.getBalance).toHaveBeenCalledOnce();
    expect(client.getHostEarnings).toHaveBeenCalledWith(NOW - EARNINGS_HOLDBACK_MS, 10);
    expect(logs).toEqual(formatEarningsTable(earningsView(
      { credits_microusd: 5_000_000, host_earnings_microusd: 12_500_000, host_held_microusd: 1_250_000 },
      sampleServed(),
    ), cfg.apiUrl));
    const out = logs.join("\n");
    expect(out).toContain("total     $13.75");
    expect(out).toContain("released  $12.50");
    expect(out).toContain("held      $1.25  (7-day holdback)");
    expect(out).toContain("cash out  http");
    expect(out).toContain("/dashboard/earnings");
    expect(out).toContain("last 7 days  served 3 jobs  49 tokens  earned $0.75");
    expect(out).toContain("recently served");
    expect(out).toMatch(/job_1 +llama-3\.2-1b-instruct +30 tokens  \$0\.50/);
    expect(out).toContain("pool (free)");
    expect(out).toContain(localTime(NOW - 86_400_000));
    expect(out).not.toContain("spend");
  });

  it("--json prints the earnings shape", async () => {
    const cfg = baseCfg();
    const client = fakeEarningsClient();
    const { logs, restore } = captureLogs();

    await earningsCommand(["--json"], cfg, client, () => NOW);
    restore();

    expect(JSON.parse(logs.join("\n"))).toEqual(earningsView(
      { credits_microusd: 5_000_000, host_earnings_microusd: 12_500_000, host_held_microusd: 1_250_000 },
      sampleServed(),
    ));
  });

  it("treats missing host_held_microusd as 0 held; sub-cent pay isn't rounded to $0.00", async () => {
    const view = earningsView(
      { credits_microusd: 0, host_earnings_microusd: 10_000_000 },
      { window: { since: 0, until: NOW }, totals: { jobs: 0, total_tokens: 0, earned_microusd: 0 }, jobs: [] },
    );
    expect(view.released_microusd).toBe(10_000_000);
    expect(view.held_microusd).toBe(0);
    expect(view.total_microusd).toBe(10_000_000);
    expect(formatEarningsTable(view)).toEqual([
      "total     $10.00",
      "released  $10.00",
      "held      $0.00  (7-day holdback)",
      "",
      "last 7 days  served 0 jobs  0 tokens  earned $0.00",
      "",
      "recently served",
      "  (none)",
    ]);
    const tiny = earningsView(
      { credits_microusd: 0, host_earnings_microusd: 0, host_held_microusd: 100 },
      { window: { since: 0, until: NOW }, totals: { jobs: 1, total_tokens: 6, earned_microusd: 100 }, jobs: [] },
    );
    expect(formatEarningsTable(tiny)[2]).toBe("held      <$0.01  (7-day holdback)");
    expect(formatEarningsTable(tiny)[4]).toBe("last 7 days  served 1 job  6 tokens  earned <$0.01");
  });

  it("errors print English, not the stored code", async () => {
    expect(earningsErrorCopy("unauthorized")).toContain("neuronpool login");
    expect(earningsErrorCopy("nope_code")).toBe("We couldn't load your earnings. Try again.");
    expect(earningsErrorCopy("nope_code")).not.toContain("nope_code");

    const cases = ["unauthorized", "nope_code"] as const;
    for (const code of cases) {
      const cfg = baseCfg();
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        earningsCommand(
          [],
          cfg,
          fakeEarningsClient({
            getBalance: vi.fn(async () => {
              throw new Error(`balance 401: ${JSON.stringify({ error: code })}`);
            }),
          }),
          () => NOW,
        ),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(err.join("\n")).toBe(earningsErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
    }
  });
});

function fakeStatusClient(overrides: Partial<StatusClient> = {}): StatusClient {
  return {
    health: vi.fn(async () => ({ ok: true })),
    hosts: vi.fn(async () => ({
      hosts: [
        {
          id: "host_1",
          hostname: "studio-linux",
          os: "linux",
          runner: "llamacpp",
          online: true,
          revoked_at: null,
          last_heartbeat_at: NOW,
        },
        {
          id: "host_2",
          hostname: "old-box",
          os: "linux",
          runner: "llamacpp",
          online: false,
          revoked_at: NOW - 86_400_000,
          last_heartbeat_at: null,
        },
      ],
    })),
    ...overrides,
  };
}

describe("status command", () => {
  it("prints English host rows, not JSON", async () => {
    const client = fakeStatusClient();
    const { logs, restore } = captureLogs();
    await statusCommand([], client);
    restore();

    expect(client.health).toHaveBeenCalledOnce();
    expect(client.hosts).toHaveBeenCalledOnce();
    const out = logs.join("\n");
    expect(out).toBe(
      [
        "api    ok",
        "hosts  2",
        `studio-linux  linux · llamacpp  online  last seen ${localTime(NOW)}`,
        `old-box       linux · llamacpp  revoked  ${localTime(NOW - 86_400_000)}`,
      ].join("\n"),
    );
    expect(out).not.toContain('"health"');
    expect(out).not.toContain("job cap");
    expect(out).not.toContain("max_concurrency");
  });

  it("prints job cap when GET /v1/hosts includes max_concurrency", async () => {
    const client = fakeStatusClient({
      hosts: vi.fn(async () => ({
        hosts: [
          {
            id: "host_1",
            hostname: "studio-linux",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            max_concurrency: 2,
          },
        ],
      })),
    });
    const { logs, restore } = captureLogs();
    await statusCommand([], client);
    restore();
    expect(logs.join("\n")).toContain(
      `studio-linux  linux · llamacpp  online  job cap 2  last seen ${localTime(NOW)}`,
    );
    expect(logs.join("\n")).not.toContain("max_concurrency");
  });

  it("prints advertised models when GET /v1/hosts includes them", async () => {
    const client = fakeStatusClient({
      hosts: vi.fn(async () => ({
        hosts: [
          {
            id: "host_1",
            hostname: "studio-linux",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            max_concurrency: 1,
            models: ["llama-3.1-8b", "nomic-embed"],
          },
        ],
      })),
    });
    const { logs, restore } = captureLogs();
    await statusCommand([], client);
    restore();
    expect(logs.join("\n")).toContain(
      `studio-linux  linux · llamacpp  online  job cap 1  llama-3.1-8b +1  last seen ${localTime(NOW)}`,
    );
  });

  it("prints reputation when GET /v1/hosts includes it", async () => {
    const client = fakeStatusClient({
      hosts: vi.fn(async () => ({
        hosts: [
          {
            id: "host_1",
            hostname: "studio-linux",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            reputation: 50,
            probation: 1,
            quarantined: 0,
          },
          {
            id: "host_2",
            hostname: "old-box",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            reputation: 85,
            probation: 0,
            quarantined: 0,
          },
          {
            id: "host_3",
            hostname: "watch-box",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            reputation: 55,
            probation: 0,
            quarantined: 0,
          },
          {
            id: "host_4",
            hostname: "bad-box",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            reputation: 20,
            probation: 0,
            quarantined: 1,
          },
        ],
      })),
    });
    const { logs, restore } = captureLogs();
    await statusCommand([], client);
    restore();
    const out = logs.join("\n");
    expect(out).toContain(
      `studio-linux  linux · llamacpp  online  Probation 50  last seen ${localTime(NOW)}`,
    );
    expect(out).toContain(`old-box       linux · llamacpp  online  Trusted 85  last seen ${localTime(NOW)}`);
    expect(out).toContain(`watch-box     linux · llamacpp  online  Watch 55  last seen ${localTime(NOW)}`);
    expect(out).toContain(`bad-box       linux · llamacpp  online  Quarantined  last seen ${localTime(NOW)}`);
    expect(out).not.toContain("probation");
    expect(out).not.toContain("quarantined");
  });

  it("prints public on/off when GET /v1/hosts includes sell_idle", async () => {
    const client = fakeStatusClient({
      hosts: vi.fn(async () => ({
        hosts: [
          {
            id: "host_1",
            hostname: "studio-linux",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            sell_idle: 1,
          },
          {
            id: "host_2",
            hostname: "old-box",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            sell_idle: 0,
          },
          {
            id: "host_3",
            hostname: "dead-box",
            os: "linux",
            runner: "llamacpp",
            online: false,
            revoked_at: NOW,
            last_heartbeat_at: null,
            sell_idle: 1,
          },
          {
            id: "host_4",
            hostname: "paused-box",
            os: "macos",
            runner: "mlx",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            sell_idle: 1,
            unverifiable: 1,
          },
        ],
      })),
    });
    const { logs, restore } = captureLogs();
    await statusCommand([], client);
    restore();
    const out = logs.join("\n");
    expect(out).toContain(
      `studio-linux  linux · llamacpp  online  public on  last seen ${localTime(NOW)}`,
    );
    expect(out).toContain(
      `paused-box    macos · mlx  online  public paused (unverifiable; re-checked hourly)  last seen ${localTime(NOW)}`,
    );
    expect(out).toContain(`old-box       linux · llamacpp  online  public off  last seen ${localTime(NOW)}`);
    expect(out).toContain(`dead-box      linux · llamacpp  revoked  ${localTime(NOW)}`);
    expect(out).not.toContain("sell_idle");
    expect(out.split("\n").find((line) => line.startsWith("dead-box"))).not.toContain("public");
  });

  it("prints hardware when GET /v1/hosts includes it", async () => {
    const client = fakeStatusClient({
      hosts: vi.fn(async () => ({
        hosts: [
          {
            id: "host_1",
            hostname: "studio-linux",
            os: "linux",
            runner: "llamacpp",
            online: true,
            revoked_at: null,
            last_heartbeat_at: NOW,
            hardware: { gpus: [{ model: "RTX A4000", vram_gb: 16 }] },
          },
        ],
      })),
    });
    const { logs, restore } = captureLogs();
    await statusCommand([], client);
    restore();
    expect(logs.join("\n")).toContain(
      `studio-linux  linux · llamacpp  online  RTX A4000 16 GB  last seen ${localTime(NOW)}`,
    );
    expect(logs.join("\n")).not.toContain("vram_gb");
  });

  it("empty hosts tells the operator to serve", async () => {
    expect(formatStatusTable({ ok: true }, [])).toEqual([
      "api    ok",
      "hosts  0",
      "No computers. Add this one with: neuronpool serve",
    ]);
  });

  it("--json prints the API payload", async () => {
    const client = fakeStatusClient();
    const { logs, restore } = captureLogs();
    await statusCommand(["--json"], client);
    restore();
    const body = JSON.parse(logs.join("\n")) as { health: { ok: boolean }; hosts: Array<{ hostname: string }> };
    expect(body.health).toEqual({ ok: true });
    expect(body.hosts.map((h) => h.hostname)).toEqual(["studio-linux", "old-box"]);
  });

  it("errors print English, not the stored code", async () => {
    expect(statusErrorCopy("unauthorized")).toContain("neuronpool login");
    expect(statusErrorCopy("nope_code")).toBe("We couldn't load your computers. Try again.");
    expect(statusErrorCopy("nope_code")).not.toContain("nope_code");

    const cases = ["unauthorized", "nope_code"] as const;
    for (const code of cases) {
      const exit = vi.spyOn(process, "exit").mockImplementation(((status?: number) => {
        throw new Error(`exit ${status}`);
      }) as typeof process.exit);
      const err: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        err.push(args.map(String).join(" "));
      });
      const { restore } = captureLogs();
      await expect(
        statusCommand(
          [],
          fakeStatusClient({
            hosts: vi.fn(async () => {
              throw new Error(`hosts 401: ${JSON.stringify({ error: code })}`);
            }),
          }),
        ),
      ).rejects.toThrow(/exit 1/);
      restore();
      exit.mockRestore();
      errSpy.mockRestore();
      expect(err.join("\n")).toBe(statusErrorCopy(code));
      expect(err.join("\n")).not.toContain(code);
    }
  });
});

describe("telemetry command", () => {
  it("on persists telemetry=true and prints consent copy", () => {
    const cfg = baseCfg();
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    telemetryCommand(["on"], cfg, (c) => saved.push({ ...c }));
    restore();
    expect(cfg.telemetry).toBe(true);
    expect(saved.at(-1)?.telemetry).toBe(true);
    const out = logs.join("\n");
    expect(out).toContain("Telemetry is on");
    expect(out).toContain("OFF by default");
    expect(out).toContain("never send prompts");
  });

  it("off persists telemetry=false", () => {
    const cfg = baseCfg({ telemetry: true });
    const saved: HostConfig[] = [];
    const { logs, restore } = captureLogs();
    telemetryCommand(["off"], cfg, (c) => saved.push({ ...c }));
    restore();
    expect(cfg.telemetry).toBe(false);
    expect(saved.at(-1)?.telemetry).toBe(false);
    expect(logs.join("\n")).toContain("Telemetry is off");
  });

  it("show prints the exact payload that would be sent", () => {
    const cfg = baseCfg({ models: ["llama-3.2-1b-instruct"] });
    const { logs, restore } = captureLogs();
    telemetryCommand(["show"], cfg, () => {});
    restore();
    const out = logs.join("\n");
    expect(out).toContain("Telemetry is off");
    expect(out).toContain("payload that would be sent");
    const jsonStart = out.indexOf("[");
    const payloads = JSON.parse(out.slice(jsonStart)) as Array<{ kind: string; model_family: string }>;
    expect(payloads.map((p) => p.kind)).toEqual(["runner_stats", "crash"]);
    expect(payloads[0]?.model_family).toBe("llama");
    expect(out).not.toContain("ht-neuronpool");
  });
});
