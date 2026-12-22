import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_getMiniflareWorkerOptions as workerOptionsFrom, unstable_splitSqlQuery as statementsIn } from "wrangler";
import { openFront } from "./front.mjs";
import { checkFee, keepKeys, misspelled, settings as settingsFrom, summary } from "./settings.mjs";
import { BEAT_MS, checkAddress, checkFolder, checkPort, helpersOf, leaveFolder, markFolder, portFrom, scratchFolder, spaceState, takeFolder } from "./start.mjs";
import { tidyAnswers } from "./tidy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD = path.join(ROOT, "dist/worker");
const MIGRATIONS = path.join(ROOT, "apps/coordinator/migrations");
const DATA = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, ".neuronpool-data"));
const HOST = process.env.HOST || "0.0.0.0";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

async function ready() {
  const port = portFrom(process.env.PORT);
  checkAddress(process.env.APP_URL);
  checkFee(process.env.PAYOUT_FEE_BPS);
  const fresh = !existsSync(path.join(DATA, "keys.json"));
  checkFolder(DATA);
  if (fresh) console.log(`No data in ${DATA}. Starting an empty NeuronPool there. To open an existing one, set DATA_DIR to its folder.`);
  await takeFolder(DATA);
  markFolder(DATA, []);
  process.env.TMPDIR = scratchFolder(DATA);
  try {
    await checkPort(HOST, port);
    return { port, environment: keepKeys(process.env, DATA) };
  } catch (error) {
    leaveFolder(DATA);
    throw error;
  }
}

const settings = () => settingsFrom(environment, PORT);

async function migrate(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)").run();
  const { results } = await db.prepare("SELECT name FROM d1_migrations").all();
  const applied = new Set(results.map((row) => row.name));
  const pending = readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql") && !applied.has(name)).sort();
  for (const name of pending) {
    const statements = statementsIn(readFileSync(path.join(MIGRATIONS, name), "utf8")).map((sql) => db.prepare(sql));
    await db.batch([...statements, db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name)]);
  }
  return pending.length;
}

if (!existsSync(path.join(BUILD, "index.js"))) {
  console.error("Build it first: npx wrangler deploy --dry-run --outdir dist/worker");
  process.exit(1);
}

const { port: PORT, environment } = await ready().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
let helpers = [];
const beating = setInterval(() => {
  try {
    markFolder(DATA, helpers);
  } catch (error) {
    if (error.code !== "ENOSPC") console.error(`Can't write to ${DATA} (${error.code})`);
  }
}, BEAT_MS);
process.on("exit", () => {
  try {
    leaveFolder(DATA);
  } catch {}
});

const { modulesRules: _rules, email: _mail, d1Databases, kvNamespaces, r2Buckets, ...workerOptions } = workerOptionsFrom(path.join(ROOT, "wrangler.jsonc")).workerOptions;

const byName = (bindings) => Object.fromEntries(Object.keys(bindings).map((name) => [name, { id: name }]));

const options = () =>
  convertV4MiniflareOptions({
    ...workerOptions,
    name: "neuronpool",
    modulesRoot: BUILD,
    modules: [
      { type: "ESModule", path: path.join(BUILD, "index.js") },
      ...readdirSync(BUILD)
        .filter((name) => /\.(md|sh|ps1)$/.test(name))
        .map((name) => ({ type: "Text", path: path.join(BUILD, name) })),
    ],
    bindings: settings(),
    d1Databases: byName(d1Databases),
    kvNamespaces: byName(kvNamespaces),
    r2Buckets: byName(r2Buckets),
    serviceBindings: { SERVER_STATE: () => Response.json(spaceState(DATA)), OUTSIDE: { network: { allow: ["public"], tlsOptions: { trustBrowserCas: true } } } },
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    unsafeLocalExplorer: false,
    unsafeTriggerHandlers: false,
    resourcePersistencePath: DATA,
  });

tidyAnswers(DATA, Date.now());
const server = new Miniflare(options());
const changes = await migrate(await server.getD1Database("DB"));
const target = await server.ready;
const front = await openFront({ host: HOST, port: PORT, target: () => target, trustProxy: process.env.TRUST_PROXY === "1" }).catch(async (error) => {
  console.error(`NeuronPool can't open port ${PORT} (${error.code})`);
  await server.dispose();
  process.exit(1);
});
helpers = helpersOf(process.pid);
console.log(`NeuronPool is running at ${settings().APP_URL} (${changes} database changes applied)`);
for (const line of [...summary(settings(), { folder: DATA, host: HOST, port: PORT }), ...misspelled(process.env, PORT)]) console.log(line);
const paying = settings();
const liveKey = /^(sk|rk)_live_/.test(paying.STRIPE_SECRET_KEY ?? "");
if (paying.STRIPE_SECRET_KEY && paying.AIR_GAPPED === "1") console.log("Payments are off: AIR_GAPPED=1 turns off STRIPE_SECRET_KEY. Set AIR_GAPPED=0 to sell credits.");
else if (paying.STRIPE_SECRET_KEY && paying.STRIPE_MODE && (paying.STRIPE_MODE === "live") !== liveKey)
  console.log(`Payments are paused: STRIPE_MODE is ${paying.STRIPE_MODE} but the key is a ${liveKey ? "live" : "test"} key. Remove STRIPE_MODE or make them match.`);

const worker = await server.getWorker();
let working = false;
const maintenance = setInterval(async () => {
  if (working) return;
  working = true;
  const space = spaceState(DATA);
  if (!space.ok) console.error(`The disk is almost full: ${space.free_mb} MB left. Free some space, or questions and sign-ins fail.`);
  try {
    await worker.scheduled({ cron: "* * * * *" });
  } catch (error) {
    console.error("Maintenance failed", error);
  } finally {
    working = false;
  }
}, MINUTE_MS);

const tidying = setInterval(() => {
  try {
    tidyAnswers(DATA, Date.now());
  } catch (error) {
    console.error("Tidying failed", error);
  }
}, HOUR_MS);

async function stop() {
  clearInterval(maintenance);
  clearInterval(tidying);
  clearInterval(beating);
  front.close();
  front.closeAllConnections();
  await server.dispose();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
