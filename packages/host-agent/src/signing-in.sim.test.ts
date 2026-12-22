import { afterEach, describe, expect, it, vi } from "vitest";

import { inviteCodeFrom, loginCommand, poolCommand, serverAddress, statusCommand, type PoolClient } from "./cli";
import type { HostConfig } from "./config";
import { processorName, type ExecFn } from "./hardware";

const SITE = "https://site.test";

function listening() {
  const said: string[] = [];
  const hear = (line: unknown) => void said.push(String(line));
  vi.spyOn(console, "log").mockImplementation(hear);
  vi.spyOn(console, "error").mockImplementation(hear);
  const exits: unknown[] = [];
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => void exits.push(code)) as never);
  return { said, exits, text: () => said.join("\n") };
}

const refusing = (status: number, error: string) => async () => {
  throw new Error(`hosts ${status}: ${JSON.stringify({ error })}`);
};

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("signing in with a key made on the site", () => {
  const cases = [
    { name: "a key the server knows", hosts: async () => ({ account: { email: "ana@example.com" } }), kept: true, says: "as ana@example.com", exits: [] },
    { name: "a company's key", hosts: async () => ({ account: null }), kept: true, says: "Signed in to site.test. Start", exits: [] },
    { name: "a key the server refuses", hosts: refusing(401, "unauthorized"), kept: false, says: "doesn't know that sign-in key", exits: [1] },
    { name: "a server out of reach", hosts: async () => Promise.reject(new TypeError("fetch failed")), kept: true, says: "Saved the sign-in key.", exits: [] },
    { name: "a server in trouble", hosts: refusing(503, "unavailable"), kept: true, says: "Saved the sign-in key.", exits: [] },
  ];
  it.each(cases)("$name", async ({ hosts, kept, says, exits }) => {
    const heard = listening();
    const cfg: HostConfig = { apiUrl: SITE, hostToken: "ht-neuronpool-before" };
    const saved: HostConfig[] = [];
    await loginCommand(["--token", "ht-neuronpool-after"], cfg, { save: (next) => saved.push({ ...next }), createKeys: () => ({ signPub: "pub" }), hosts });
    expect(heard.text()).toContain(says);
    expect(heard.exits).toEqual(exits);
    expect(saved.at(-1)?.hostToken === "ht-neuronpool-after").toBe(kept);
    expect(heard.text()).not.toContain("ht-neuronpool-after");
  });

  it("an address without https:// still works, and one that is no address is named", async () => {
    const known: Array<[string, string | null]> = [
      ["neuronpool.org", "https://neuronpool.org"],
      [" https://neuronpool.org/ ", "https://neuronpool.org"],
      ["localhost:8787", "http://localhost:8787"],
      ["127.0.0.1:8787", "http://127.0.0.1:8787"],
      ["192.168.1.20:8787", "http://192.168.1.20:8787"],
      ["172.20.0.4:80", "http://172.20.0.4:80"],
      ["172.40.0.4", "https://172.40.0.4"],
      ["studio.local:8787", "http://studio.local:8787"],
      ["http://pool.example.com", "http://pool.example.com"],
      ["http://coordinator:8787", "http://coordinator:8787"],
      ["ftp://files.example.com", null],
      ["https://me:secret@example.com", null],
      ["nonsense", null],
      ["two words", null],
      ["", null],
      ["--token", null],
    ];
    for (const [asked, address] of known) expect(serverAddress(asked), asked).toBe(address);
    const heard = listening();
    const cfg: HostConfig = { apiUrl: SITE, hostToken: "ht-neuronpool-before" };
    await loginCommand(["--api", "nonsense", "--token", "ht-neuronpool-after"], cfg, { save: () => expect.unreachable("saved"), createKeys: () => ({ signPub: "pub" }), hosts: async () => ({}) });
    expect(heard.text()).toContain('"nonsense" isn\'t a server address.');
    expect(cfg).toEqual({ apiUrl: SITE, hostToken: "ht-neuronpool-before" });
  });

  it("status names the account, and stays quiet with a server that doesn't say", async () => {
    for (const account of [{ email: "ana@example.com" }, null, undefined]) {
      const heard = listening();
      await statusCommand([], { health: async () => ({ ok: true }), hosts: async () => ({ hosts: [], account }) });
      expect(heard.text().includes("Signed in as")).toBe(Boolean(account));
      vi.restoreAllMocks();
    }
  });
});

describe("pools from the Terminal", () => {
  const detail = (id: string) => ({ pool: { id, name: `Pool ${id}`, role: "member" }, members: [], hosts: [], counts: { members: 1, hosts: 0, online_hosts: 0 } });
  const client = (over: Partial<PoolClient>): PoolClient => ({ joinPool: vi.fn(), poolDetail: vi.fn(async (id: string) => detail(id)), attachPoolHost: vi.fn(), detachPoolHost: vi.fn(), pools: async () => ({ pools: [] }), ...over }) as PoolClient;

  it("takes a code or the whole link, in any letter case", async () => {
    for (const asked of ["abcd2345ef", "ABCD2345EF", " https://site.test/join/abcd2345ef ", "https://site.test/join/ABCD2345EF?from=mail", "site.test/join/abcd2345ef#top"]) expect(inviteCodeFrom(asked), asked).toBe("abcd2345ef");
    const joinPool = vi.fn(async () => ({ pool: { id: "p1", name: "Squad", role: "member" }, joined: true }));
    listening();
    await poolCommand(["join", "https://site.test/join/ABCD2345EF"], { apiUrl: SITE }, client({ joinPool: joinPool as never }), () => {});
    expect(joinPool).toHaveBeenCalledWith("abcd2345ef");
  });

  it.each([
    ["unknown_host", 404, "removed from your account"],
    ["unavailable", 503, "Run the same command again"],
  ])("says the person joined when only the computer could not (%s)", async (error, status, says) => {
    const heard = listening();
    const saved: HostConfig[] = [];
    const joinPool = async () => ({ pool: { id: "p1", name: "Squad", role: "member" }, joined: true });
    const attachPoolHost = async () => {
      throw new Error(`pool ${status}: ${JSON.stringify({ error })}`);
    };
    await poolCommand(["join", "abcd2345ef"], { apiUrl: SITE, hostId: "h1" }, client({ joinPool, attachPoolHost } as never), (cfg) => saved.push({ ...cfg }));
    expect(heard.text()).toContain("joined pool Squad");
    expect(heard.text()).toContain(says);
    expect(heard.text()).not.toContain("now answers");
    expect(saved.at(-1)?.poolId).toBe("p1");
    expect(process.exitCode).toBe(1);
  });

  it("shows pools joined on the site, and says leaving here keeps the membership", async () => {
    const heard = listening();
    await poolCommand(["status"], { apiUrl: SITE }, client({ pools: async () => ({ pools: [{ id: "a" }, { id: "b" }] }) }), () => {});
    expect(heard.text()).toContain("Pool a");
    expect(heard.text()).toContain("Pool b");
    await poolCommand(["leave"], { apiUrl: SITE, poolId: "a" }, client({}), () => {});
    expect(heard.text()).toContain(`You are still a member. To leave the pool, open ${SITE}/pools/a`);
  });
});

describe("a processor's name", () => {
  const lscpu = (model: string | null): ExecFn => (() => (model === null ? { status: 127, stdout: "", stderr: "" } : { status: 0, stdout: `Architecture: aarch64\nModel name:   ${model}\nModel: 0`, stderr: "" })) as never;
  it.each([
    ["linux", "AMD Ryzen 9", null, null, "AMD Ryzen 9"],
    ["linux", "unknown", "Cortex-A76", "Raspberry Pi 5 Model B Rev 1.0\0", "Raspberry Pi 5 Model B Rev 1.0"],
    ["linux", undefined, "Neoverse-N1", null, "Neoverse-N1"],
    ["linux", " ", "-", null, "unknown"],
    ["linux", undefined, null, null, "unknown"],
    ["win32", undefined, "Neoverse-N1", null, "unknown"],
  ])("%s told %s, lscpu %s, board %s", (platform, told, listed, board, name) => {
    expect(processorName(platform, told, lscpu(listed), (file) => (file.includes("devicetree") ? board : null))).toBe(name);
  });
});

describe("waiting for a sign-in to be approved", () => {
  const LIFE_S = 900;
  const seeds = Array.from({ length: 40 }, (_, at) => 17_201 + at);
  it.each(seeds)("trouble on the way never ends the wait early (seed %i)", async (seed) => {
    let state = seed;
    const random = () => ((state = (state * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const heard = listening();
    let now = 0;
    const approvedAt = seed % 5 === 0 ? (LIFE_S - 1) * 1_000 : random() * LIFE_S * 1_300;
    const denied = random() < 0.15;
    const failing = random() * 0.7;
    let polls = 0;
    const cfg: HostConfig = { apiUrl: SITE };
    await loginCommand([], cfg, {
      save: () => {},
      createKeys: () => ({ signPub: "pub" }),
      openBrowser: () => {},
      now: () => now,
      sleep: async (ms) => void (now += Math.max(ms, 1)),
      client: {
        requestDeviceCode: async () => ({ device_code: "code", user_code: "ABCD-1234", verification_uri: `${SITE}/device`, verification_uri_complete: `${SITE}/device?user_code=ABCD-1234`, expires_in: LIFE_S, interval: 5 }),
        pollDeviceToken: async () => {
          polls += 1;
          const settled = now >= approvedAt && approvedAt < LIFE_S * 1_000;
          if (random() < failing && now < LIFE_S * 1_000 - 60_000) {
            const kind = Math.floor(random() * 4);
            if (kind === 0) throw new TypeError("fetch failed");
            if (kind === 1) throw new SyntaxError("Unexpected token '<'");
            return { error: kind === 2 ? "server_busy" : "rate_limited" };
          }
          if (settled) return denied ? { error: "access_denied" } : { access_token: "ht-neuronpool-fresh", account: "ana@example.com" };
          return { error: now >= LIFE_S * 1_000 ? "expired_token" : "authorization_pending" };
        },
      },
    });
    const inTime = approvedAt < LIFE_S * 1_000;
    expect(cfg.hostToken, `seed ${seed}: approved at ${approvedAt}, ended at ${now}`).toBe(inTime && !denied ? "ht-neuronpool-fresh" : undefined);
    expect(heard.exits).toEqual(inTime && !denied ? [] : [1]);
    expect(heard.text()).toContain(!inTime ? "expired" : denied ? "turned down" : "Signed in to site.test as ana@example.com");
    expect(heard.text()).not.toContain("Unexpected token");
    expect(polls).toBeLessThan(200);
  });

  it.each([0, 1, 3, 4])("a code that runs out %i times is replaced, a few times", async (lost) => {
    const heard = listening();
    let now = 0;
    let codes = 0;
    let opened = 0;
    const cfg: HostConfig = { apiUrl: SITE };
    await loginCommand([], cfg, {
      save: () => {},
      createKeys: () => ({ signPub: "pub" }),
      openBrowser: () => void (opened += 1),
      now: () => now,
      sleep: async (ms) => void (now += Math.max(ms, 1)),
      client: {
        requestDeviceCode: async () => {
          codes += 1;
          return { device_code: `code-${codes}`, user_code: `CODE-000${codes}`, verification_uri: `${SITE}/device`, verification_uri_complete: `${SITE}/device?user_code=CODE-000${codes}`, expires_in: LIFE_S, interval: 5 };
        },
        pollDeviceToken: async (code) => (code === `code-${lost + 1}` ? { access_token: "ht-neuronpool-fresh", account: "ana@example.com" } : { error: now % 2 ? "expired_token" : "authorization_pending" }),
      },
    });
    const signedIn = lost <= 3;
    expect(cfg.hostToken).toBe(signedIn ? "ht-neuronpool-fresh" : undefined);
    expect(heard.exits).toEqual(signedIn ? [] : [1]);
    expect(codes).toBe(signedIn ? lost + 1 : 4);
    expect(opened).toBe(1);
    expect(heard.text()).toContain("The code works for 15 minutes.");
    for (let at = 1; at <= codes; at += 1) expect(heard.text()).toContain(`CODE-000${at}`);
  });

  it("a server that moved is named with the command to run", async () => {
    const { createServer } = await import("node:http");
    const listen = (handler: Parameters<typeof createServer>[1]) =>
      new Promise<{ url: string; close: () => void }>((resolve) => {
        const server = createServer(handler!).listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() }));
      });
    const fresh = await listen((_, res) => void res.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"unauthorized"}'));
    const old = await listen((req, res) => void res.writeHead(308, { Location: `${fresh.url}${req.url}` }).end());
    try {
      const heard = listening();
      await loginCommand([], { apiUrl: old.url }, { save: () => {}, sleep: async () => {}, openBrowser: () => {} });
      expect(heard.text()).toContain(`now answers at ${fresh.url}. Sign in there with: neuronpool login --api ${fresh.url}`);
      expect(heard.exits).toEqual([1]);
    } finally {
      old.close();
      fresh.close();
    }
  });
});
