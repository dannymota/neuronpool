import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { formatAuditCsv } from "./accounts/audit";
import { CHECKS_KEPT_MS, runRetentionPurge } from "./accounts/retention";
import { makeApp, seeded } from "./test-helpers";
import type { AuditEvent, Bindings } from "./types";
import { provisionCloudflare, type CommandRunner } from "../../../packages/create-coordinator/src/provision";
import { scaffold } from "../../../packages/create-coordinator/src/scaffold";

const ROOT = path.resolve(__dirname, "../../..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "np-server-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

type Lock = { pid: number; machine: string; helpers?: number[]; touched: number };
type Start = {
  QUIET_MS: number;
  LOW_BYTES: number;
  portFrom: (value?: string) => number;
  checkAddress: (value?: string) => void;
  checkFolder: (folder: string, user?: number) => void;
  scratchFolder: (folder: string, wanted?: string) => string;
  checkPort: (host: string, port: number) => Promise<void>;
  heldBy: (lock: Lock | null, who: { now: number; machine: string; pid: number; isAlive: (pid: number) => boolean }) => boolean;
  takeFolder: (folder: string, opts: Record<string, unknown>) => Promise<void>;
  markFolder: (folder: string, helpers: number[], machine?: string) => void;
  leaveFolder: (folder: string) => void;
  readLock: (folder: string) => Lock | null;
  spaceState: (folder: string, free: () => number) => { ok: boolean; problem?: string };
};
type Front = {
  addressOf: (headers: Record<string, string>, socket: string, trust: boolean) => string;
  openFront: (opts: { host: string; port: number; target: () => URL; trustProxy?: boolean; stallMs?: number }) => Promise<http.Server>;
};
const load = <T>(name: string) => import(/* @vite-ignore */ path.join(ROOT, "deploy", name)) as Promise<T>;
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;
const listen = (server: net.Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve(portOf(server))));

describe("starting your own server", () => {
  it("keeps its working files in the data folder when the temp folder can't be written", async () => {
    const { scratchFolder } = await load<Start>("start.mjs");
    const data = path.join(scratch, "locked-temp");
    fs.mkdirSync(data);
    expect(scratchFolder(data, scratch)).toBe(scratch);
    const own = path.join(data, ".scratch");
    expect(scratchFolder(data, path.join(scratch, "no-such-folder"))).toBe(own);
    fs.writeFileSync(path.join(own, "left-over"), "x");
    expect(scratchFolder(data, path.join(scratch, "no-such-folder"))).toBe(own);
    expect(fs.readdirSync(own)).toEqual([]);
  });

  it("names a wrong port, address or folder instead of crashing", async () => {
    const { portFrom, checkAddress, checkFolder, checkPort } = await load<Start>("start.mjs");
    expect(portFrom(undefined)).toBe(8787);
    expect(portFrom("")).toBe(8787);
    const random = seeded(71);
    for (let turn = 0; turn < 300; turn += 1) {
      const port = Math.floor(random() * 80_000) - 5_000;
      if (port >= 1 && port <= 65_535) expect(portFrom(String(port))).toBe(port);
      else expect(() => portFrom(String(port))).toThrow(`PORT is "${port}"`);
    }
    for (const wrong of ["abc", "80.5", "8787x"]) expect(() => portFrom(wrong)).toThrow("Use a number from 1 to 65535");
    for (const fine of [undefined, "", "https://pool.example.com", "http://10.0.0.5:8787/"]) expect(() => checkAddress(fine)).not.toThrow();
    expect(() => checkAddress("pool.example.com")).toThrow("full address");
    expect(() => checkAddress("https://example.com/pool")).toThrow("not a folder");

    const file = path.join(scratch, "a-file");
    fs.writeFileSync(file, "x");
    expect(() => checkFolder(path.join(file, "data"), 1000)).toThrow(/can't write to .* as user 1000 .*chown -R 1000/s);
    const old = path.join(scratch, "old");
    fs.mkdirSync(path.join(old, ".wrangler-state"), { recursive: true });
    expect(() => checkFolder(old)).toThrow("older version");
    expect(fs.readdirSync(old)).toEqual([".wrangler-state"]);

    const busy = net.createServer();
    const port = await listen(busy);
    await expect(checkPort("127.0.0.1", port)).rejects.toThrow(`Port ${port} is in use`);
    await new Promise((resolve) => busy.close(resolve));
    await expect(checkPort("127.0.0.1", port)).resolves.toBeUndefined();
    await expect(checkPort("203.0.113.9", port)).rejects.toThrow("not an address of this computer");
  });

  it.each(Array.from({ length: 60 }, (_, at) => 7_100 + at))("lets one server at a time use a data folder (seed %i)", async (seed) => {
    const { QUIET_MS, heldBy, leaveFolder, markFolder, readLock, takeFolder } = await load<Start>("start.mjs");
    const random = seeded(seed);
    const folder = path.join(scratch, `lock-${seed}`);
    fs.mkdirSync(folder);
    await takeFolder(folder, {});
    const sameMachine = random() < 0.5;
    const running = random() < 0.5;
    const beats = running && random() < 0.7;
    fs.writeFileSync(path.join(folder, "running.json"), JSON.stringify({ pid: 4_242, machine: sameMachine ? "one" : "two", helpers: [] }));
    let now = Date.now();
    const lines: string[] = [];
    const who = { machine: "one", isAlive: () => running };
    const taking = takeFolder(folder, {
      ...who,
      clock: () => now,
      log: (line: string) => lines.push(line),
      wait: async (ms: number) => {
        now += ms;
        if (beats) fs.utimesSync(path.join(folder, "running.json"), now / 1_000, now / 1_000);
      },
    });
    const story = JSON.stringify({ seed, sameMachine, running, beats });
    if (beats) await expect(taking, story).rejects.toThrow("Another NeuronPool server is using");
    else await expect(taking, story).resolves.toBeUndefined();
    expect(lines.length, story).toBe(sameMachine && !running ? 0 : 1);
    if (beats) return;
    markFolder(folder, [], "one");
    expect(heldBy(readLock(folder), { now: Date.now(), machine: "one", pid: 1, isAlive: () => true }), story).toBe(true);
    expect(heldBy(readLock(folder), { now: Date.now() + QUIET_MS + 1_000, machine: "one", pid: 1, isAlive: () => true }), story).toBe(false);
    leaveFolder(folder);
    expect(readLock(folder), story).toBeNull();
  });

  it("says the disk is full on /health", async () => {
    const { LOW_BYTES, spaceState } = await load<Start>("start.mjs");
    const { app, env } = makeApp({});
    const random = seeded(72);
    for (let turn = 0; turn < 40; turn += 1) {
      const left = Math.floor(random() * LOW_BYTES * 2);
      const state = { fetch: async () => Response.json(spaceState(scratch, () => left)) } as unknown as Fetcher;
      const res = await app.request("/health", {}, { ...env, SERVER_STATE: state } as Bindings);
      const body = (await res.json()) as { ok: boolean; problem?: string };
      expect([res.status, body.ok, body.problem]).toEqual(left < LOW_BYTES ? [503, false, "disk_full"] : [200, true, undefined]);
    }
    const plain = await app.request("/health", {}, env);
    expect([plain.status, ((await plain.json()) as { ok: boolean }).ok]).toEqual([200, true]);
    const broken = await app.request("/health", {}, { ...env, SERVER_STATE: { fetch: async () => Promise.reject(new Error("gone")) } as unknown as Fetcher } as Bindings);
    expect(broken.status).toBe(200);
  });
});

describe("the front door of your own server", () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const site = http.createServer((request, response) => {
    seen.push(request.headers);
    if (request.url === "/refuse") {
      response.writeHead(413, { "Content-Type": "text/plain" });
      return void response.end("too large");
    }
    if (request.url === "/slow") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      let count = 0;
      const more = setInterval(() => {
        response.write(`piece ${count}\n`);
        count += 1;
        if (count < 4) return;
        clearInterval(more);
        response.end();
      }, 20);
      return;
    }
    const pieces: Buffer[] = [];
    request.on("data", (piece: Buffer) => pieces.push(piece));
    request.on("end", () => {
      response.writeHead(200, [["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]].flat());
      response.end(`${request.method} ${request.url} ${Buffer.concat(pieces).length}`);
    });
  });
  site.on("upgrade", (request, socket) => {
    seen.push(request.headers);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (piece: Buffer) => socket.write(`back ${piece.toString()}`));
  });
  afterAll(() => {
    site.closeAllConnections();
    site.close();
  });

  const ask = (port: number, opts: http.RequestOptions, body?: Buffer | string) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; pieces: number }>((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port, agent: false, ...opts }, (response) => {
        let text = "";
        let pieces = 0;
        response.on("data", (piece: Buffer) => {
          text += piece.toString();
          pieces += 1;
        });
        response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, text, pieces }));
        response.on("error", reject);
      });
      request.on("error", reject);
      request.end(body);
    });

  it("believes a caller's address only from the web server you run", async () => {
    const { addressOf, openFront } = await load<Front>("front.mjs");
    const target = await listen(site);
    for (let seed = 7_301; seed <= 7_340; seed += 1) {
      const random = seeded(seed);
      const trustProxy = random() < 0.5;
      const front = await openFront({ host: "127.0.0.1", port: 0, target: () => new URL(`http://127.0.0.1:${target}`), trustProxy });
      const real = `198.51.100.${Math.floor(random() * 250)}`;
      const headers: Record<string, string> = { Host: "pool.example.com" };
      if (random() < 0.6) headers["CF-Connecting-IP"] = "203.0.113.7";
      if (random() < 0.6) headers["X-Forwarded-For"] = random() < 0.2 ? "not-an-address" : `203.0.113.8, ${real}`;
      if (random() < 0.5) headers["CF-IPCountry"] = "DE";
      if (random() < 0.5) headers["MF-Route-Override"] = "elsewhere";
      const body = Buffer.alloc(Math.floor(random() * 300_000), 7);
      const answer = await ask(portOf(front), { method: "POST", path: "/echo?a=1", headers }, body);
      const story = JSON.stringify({ seed, trustProxy, headers });
      expect(answer.text, story).toBe(`POST /echo?a=1 ${body.length}`);
      expect(answer.headers["set-cookie"], story).toEqual(["a=1", "b=2"]);
      const got = seen.at(-1)!;
      const told = trustProxy && headers["X-Forwarded-For"]?.includes(real);
      expect(got["cf-connecting-ip"], story).toBe(told ? real : "127.0.0.1");
      expect(got["cf-ipcountry"], story).toBe(trustProxy ? headers["CF-IPCountry"] : undefined);
      expect(got["x-forwarded-for"], story).toBe(trustProxy ? headers["X-Forwarded-For"] : undefined);
      expect(got["mf-route-override"], story).toBeUndefined();
      expect(got.host, story).toBe("pool.example.com");
      front.closeAllConnections();
      front.close();
    }
    expect(addressOf({ "x-forwarded-for": "::ffff:10.0.0.9" }, "::1", true)).toBe("10.0.0.9");
    expect(addressOf({}, "::ffff:10.0.0.4", false)).toBe("10.0.0.4");
  });

  it("lets go of a request whose rest never arrives, and waits for one that is only slow", async () => {
    const { openFront } = await load<Front>("front.mjs");
    const front = await openFront({ host: "127.0.0.1", port: 0, target: () => new URL(`http://127.0.0.1:${portOf(site)}`), stallMs: 150 });
    const talk = (pieces: string[]) =>
      new Promise<string>((resolve) => {
        const socket = net.connect(portOf(front), "127.0.0.1");
        let heard = "";
        socket.on("data", (chunk) => {
          heard += chunk;
          if (heard.includes("POST /echo")) socket.end();
        });
        socket.on("close", () => resolve(heard));
        socket.write("POST /echo HTTP/1.1\r\nHost: pool.example.com\r\nContent-Length: 6\r\n\r\n");
        pieces.forEach((piece, at) => setTimeout(() => socket.write(piece), 80 * (at + 1)));
      });
    const [short, slow] = await Promise.all([talk(["ab"]), talk(["a", "b", "c", "d", "e", "f"])]);
    expect(short).toMatch(/^HTTP\/1\.1 408 [\s\S]*request_incomplete/);
    expect(slow).toContain("POST /echo 6");
    front.close();
  });

  it("passes on streams, sockets and early refusals, and says when the site is away", async () => {
    const { openFront } = await load<Front>("front.mjs");
    let to = new URL(`http://127.0.0.1:${portOf(site)}`);
    const front = await openFront({ host: "127.0.0.1", port: 0, target: () => to });
    const port = portOf(front);
    const slow = await ask(port, { path: "/slow" });
    expect(slow.text).toBe("piece 0\npiece 1\npiece 2\npiece 3\n");
    expect(slow.pieces).toBeGreaterThan(1);

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    for (let turn = 0; turn < 6; turn += 1) {
      const refused = await ask(port, { method: "POST", path: "/refuse", agent, headers: { "Content-Length": 30_000_000 } }, Buffer.alloc(30_000_000));
      expect([refused.status, refused.text]).toEqual([413, "too large"]);
    }
    for (let turn = 0; turn < 5; turn += 1) expect((await ask(port, { path: "/next", agent })).status).toBe(200);
    agent.destroy();

    const echoed = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /v1/host/link HTTP/1.1\r\nHost: pool.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCF-Connecting-IP: 203.0.113.7\r\n\r\n"));
      let text = "";
      let sent = false;
      socket.on("data", (piece) => {
        text += piece.toString();
        if (!sent && text.includes("\r\n\r\n")) {
          sent = true;
          socket.write("hello");
        }
        if (text.includes("back hello")) {
          resolve(text);
          socket.destroy();
        }
      });
      socket.on("error", reject);
    });
    expect(echoed).toMatch(/^HTTP\/1\.1 101 /);
    expect(seen.at(-1)!["cf-connecting-ip"]).toBe("127.0.0.1");

    const gone = net.createServer();
    const closed = await listen(gone);
    await new Promise((resolve) => gone.close(resolve));
    to = new URL(`http://127.0.0.1:${closed}`);
    const away = await ask(port, { path: "/" });
    expect([away.status, JSON.parse(away.text).error.code]).toEqual([502, "unavailable"]);
    front.closeAllConnections();
    front.close();
  });
});

describe("setting up on Cloudflare", () => {
  it.each(Array.from({ length: 40 }, (_, at) => 7_400 + at))("picks up where a stopped setup left off (seed %i)", async (seed) => {
    const random = seeded(seed);
    const outDir = path.join(scratch, `cloud-${seed}`);
    const made: string[] = [];
    const buckets = new Set<string>();
    let deployed = 0;
    const steps = 7;
    let failAt = Math.floor(random() * (steps + 3));
    const runCommand: CommandRunner = async (argv) => {
      const said = argv.join(" ");
      if (failAt-- === 0) return { code: 1, stdout: "", stderr: "network dropped" };
      const bucket = /r2 bucket create (\S+)/.exec(said)?.[1];
      if (bucket) {
        if (buckets.has(bucket)) return { code: 1, stdout: "", stderr: "The bucket you tried to create already exists, and you own it." };
        buckets.add(bucket);
      }
      const kind = said.includes("d1 create") ? "db" : /namespace create (\S+)/.exec(said)?.[1];
      if (kind) made.push(kind);
      if (/wrangler deploy/.test(said)) deployed += 1;
      return { code: 0, stdout: kind === "db" ? `"database_id": "id-db-${made.length}"` : kind ? `id = "id-${kind}-${made.length}"` : "", stderr: "" };
    };
    const setUp = async () => {
      const plan = scaffold({ outDir, accountId: "acct_1", region: "weur", domain: "pool.example.com", repoRoot: ROOT });
      await provisionCloudflare({ outDir, regionHint: plan.regionHint, name: plan.name, dbName: plan.dbName, r2Bucket: plan.r2Bucket, filesBucket: plan.filesBucket, kept: plan.kept, run: runCommand });
    };
    const broke = failAt < steps;
    if (broke) await expect(setUp()).rejects.toThrow("network dropped");
    else await setUp();
    failAt = -1;
    await setUp();
    expect(made.sort()).toEqual(["CANARY_KV", "STATS_KV", "db"]);
    expect([...buckets].sort()).toEqual(["neuronpool-files", "neuronpool-logprobs"]);
    expect(deployed).toBe(broke ? 1 : 2);
    const text = fs.readFileSync(path.join(outDir, "wrangler.jsonc"), "utf8");
    expect(text).not.toContain("__");
    expect(JSON.parse(text).vars.AIR_GAPPED).toBe("0");
    expect(() => scaffold({ outDir, accountId: "acct_2", region: "weur", domain: "pool.example.com", repoRoot: ROOT })).toThrow("belongs to another NeuronPool");
    expect(fs.readFileSync(path.join(outDir, "wrangler.jsonc"), "utf8")).toBe(text);
  });

  it("brings an older copy up to date with new parts, its own settings and the same database", () => {
    const outDir = path.join(scratch, "older copy");
    const make = () => scaffold({ outDir, accountId: "acct_1", region: "weur", domain: "pool.example.com", repoRoot: ROOT });
    make();
    const file = path.join(outDir, "wrangler.jsonc");
    const fresh = JSON.parse(fs.readFileSync(file, "utf8"));
    const old = { ...fresh, r2_buckets: [fresh.r2_buckets[0]], durable_objects: undefined, migrations: undefined, vars: { ...fresh.vars, POOL_LIMITS: "on", PAYOUT_FEE_BPS: "700" }, d1_databases: [{ ...fresh.d1_databases[0], database_id: "db-1" }] };
    fs.writeFileSync(file, JSON.stringify(old));
    make();
    const now = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(now.r2_buckets).toEqual(fresh.r2_buckets);
    expect(now.durable_objects).toEqual(fresh.durable_objects);
    expect(now.migrations).toEqual(fresh.migrations);
    expect(now.d1_databases[0].database_id).toBe("db-1");
    expect(now.vars).toEqual({ ...fresh.vars, POOL_LIMITS: "on", PAYOUT_FEE_BPS: "700" });
    expect(fs.readFileSync(path.join(outDir, "README.md"), "utf8")).toContain(`--out ${JSON.stringify(outDir)} --account acct_1 --region weur --domain pool.example.com --name neuronpool --deploy`);
  });
});

describe("records that grow", () => {
  it("keeps a week of computer checks", async () => {
    const now = Date.UTC(2026, 11, 21, 9);
    const { store } = makeApp({ now: () => now });
    const random = seeded(7_501);
    const kept: string[] = [];
    for (let at = 0; at < 1_800; at += 1) {
      const age = Math.floor((1 - at / 1_800) * 2 * CHECKS_KEPT_MS);
      const row = { id: `check-${at}`, host_id: `h${Math.floor(random() * 5)}`, nonce: "n", issued_at: now - age, answered_at: null, ok: null };
      await store.createHostChallenge(row);
      if (age <= CHECKS_KEPT_MS) kept.push(row.id);
    }
    await runRetentionPurge({ store, now, hourly: true });
    const left = (await Promise.all(["h0", "h1", "h2", "h3", "h4"].map((id) => store.listRecentHostChallenges(id, 5_000)))).flat();
    expect(left.map((row) => row.id).sort()).toEqual(kept.sort());
  });

  it("writes spreadsheet cells that can't run as formulas", () => {
    const random = seeded(7_601);
    const parts = ["=", "+", "-", "@", "\t", "\r", "2+2", ",", '"', "a", "\n", "10.0.0.1"];
    for (let turn = 0; turn < 400; turn += 1) {
      const ip = Array.from({ length: 1 + Math.floor(random() * 5) }, () => parts[Math.floor(random() * parts.length)]!).join("");
      const event = { id: "e1", ts: 1, org_id: "o", actor_type: "account", actor_id: "a", action: "x", target_type: null, target_id: null, ip, hash: "h" } as unknown as AuditEvent;
      const line = formatAuditCsv([event]).split("\n").slice(1).join("\n");
      const cell = line.slice("e1,1,o,account,a,x,,,".length, -",h,1970-01-01T00:00:00.001Z,,".length);
      const value = cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell;
      expect(value === ip || value === `'${ip}`, JSON.stringify({ ip, cell })).toBe(true);
      expect(value).not.toMatch(/^[=+\-@\t\r]/);
      if (!/^[=+\-@\t\r]/.test(ip)) expect(value).toBe(ip);
    }
  });
});
