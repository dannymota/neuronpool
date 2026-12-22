import { join } from "node:path";
import { patchWranglerIds, type KeptIds } from "./scaffold";

export type CommandResult = { code: number; stdout: string; stderr: string };
export type CommandRunner = (argv: string[]) => Promise<CommandResult>;

export type ProvisionOptions = {
  outDir: string;
  regionHint: string;
  name: string;
  dbName?: string;
  r2Bucket?: string;
  filesBucket?: string;
  kept?: KeptIds;
  run: CommandRunner;
};

export type ProvisionResult = {
  databaseId: string;
  statsKvId: string;
  canaryKvId: string;
};

export function parseNamedValue(stdout: string, key: string): string | undefined {
  const re = new RegExp(`(?<![\\w])"?${key}"?\\s*[=:]\\s*"([^"]+)"`);
  return re.exec(stdout)?.[1];
}

function requireValue(stdout: string, key: string, what: string): string {
  const value = parseNamedValue(stdout, key);
  if (!value) throw new Error(`Wrangler did not return the ${what}. Create it by hand with the steps in the README.`);
  return value;
}

async function wrangler(run: CommandRunner, args: string[]): Promise<string> {
  const argv = ["wrangler", ...args];
  const result = await run(argv);
  if (result.code !== 0) {
    throw new Error(`wrangler ${args.join(" ")} failed (exit ${result.code}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function createBucket(run: CommandRunner, bucket: string, config: string[]): Promise<void> {
  const result = await run(["wrangler", "r2", "bucket", "create", bucket, ...config]);
  const said = result.stderr || result.stdout;
  if (result.code !== 0 && !/already exists|already own/i.test(said)) throw new Error(`wrangler r2 bucket create ${bucket} failed (exit ${result.code}): ${said}`);
}

export async function provisionCloudflare(opts: ProvisionOptions): Promise<ProvisionResult> {
  const dbName = opts.dbName ?? `${opts.name}-db`;
  const r2Bucket = opts.r2Bucket ?? `${opts.name}-logprobs`;
  const wranglerPath = join(opts.outDir, "wrangler.jsonc");
  const config = ["-c", wranglerPath];

  const kept = opts.kept ?? {};
  const made = async (id: string | undefined, args: string[], key: string, what: string) => id ?? requireValue(await wrangler(opts.run, [...args, ...config]), key, what);

  const databaseId = await made(kept.databaseId, ["d1", "create", dbName, "--location", opts.regionHint], "database_id", "D1 database_id");
  patchWranglerIds(wranglerPath, { databaseId });
  const statsKvId = await made(kept.statsKvId, ["kv", "namespace", "create", "STATS_KV"], "id", "STATS_KV id");
  patchWranglerIds(wranglerPath, { statsKvId });
  const canaryKvId = await made(kept.canaryKvId, ["kv", "namespace", "create", "CANARY_KV"], "id", "CANARY_KV id");
  patchWranglerIds(wranglerPath, { canaryKvId });
  for (const bucket of [r2Bucket, opts.filesBucket ?? `${opts.name}-files`]) await createBucket(opts.run, bucket, config);

  await wrangler(opts.run, ["d1", "migrations", "apply", dbName, "--remote", ...config]);
  await wrangler(opts.run, ["deploy", ...config]);

  return { databaseId, statsKvId, canaryKvId };
}
