import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeRegion, toAppUrl } from "./args";

export type ScaffoldOptions = {
  outDir: string;
  accountId: string;
  region: string;
  domain: string;
  name?: string;
  airGapped?: boolean;
  repoRoot?: string;
};

export type ScaffoldResult = {
  outDir: string;
  files: string[];
  wranglerPath: string;
  appUrl: string;
  regionHint: string;
  name: string;
  dbName: string;
  r2Bucket: string;
  filesBucket: string;
  kept: KeptIds;
};

type HostedConfig = {
  main: string;
  build: { command: string };
  assets: { directory: string };
  vars: Record<string, string>;
  d1_databases: { binding: string; migrations_dir: string }[];
  [key: string]: unknown;
};

const REPO_FILES = ["wrangler.jsonc", "apps/coordinator/src/index.ts", "apps/coordinator/migrations", "apps/web/package.json"];

export function findRepoRoot(startDir: string = fileURLToPath(new URL("..", import.meta.url))): string {
  let dir = resolve(startDir);
  for (;;) {
    if (REPO_FILES.every((file) => existsSync(join(dir, file)))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Run this from a copy of the NeuronPool code: git clone https://github.com/dannymota/neuronpool.git");
    dir = parent;
  }
}

export type KeptIds = { databaseId?: string; statsKvId?: string; canaryKvId?: string; vars?: Record<string, string> };

export function keptIds(file: string, account: string, name: string): KeptIds {
  if (!existsSync(file)) return {};
  const saved = JSON.parse(readFileSync(file, "utf8")) as { account_id?: string; name?: string; vars?: Record<string, string>; d1_databases?: Array<{ database_id?: string }>; kv_namespaces?: Array<{ binding: string; id: string }> };
  if (saved.account_id !== account || saved.name !== name) throw new Error(`${file} belongs to another NeuronPool (${saved.name} in account ${saved.account_id}). Choose another folder with --out.`);
  const real = (id: string | undefined) => (id && !id.startsWith("__") ? id : undefined);
  const namespace = (binding: string) => real(saved.kv_namespaces?.find((item) => item.binding === binding)?.id);
  return { databaseId: real(saved.d1_databases?.[0]?.database_id), statsKvId: namespace("STATS_KV"), canaryKvId: namespace("CANARY_KV"), vars: saved.vars };
}

function posixRel(from: string, to: string): string {
  const rel = relative(from, to).replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

export function scaffold(opts: ScaffoldOptions): ScaffoldResult {
  const repoRoot = opts.repoRoot ?? findRepoRoot();
  const outDir = resolve(opts.outDir);
  const name = (opts.name?.trim() || "neuronpool").replace(/[^a-zA-Z0-9-]/g, "-");
  const regionHint = normalizeRegion(String(opts.region));
  const appUrl = toAppUrl(opts.domain);
  const dbName = `${name}-db`;
  const r2Bucket = `${name}-logprobs`;
  const filesBucket = `${name}-files`;
  const { $schema: _schema, ...hosted } = JSON.parse(readFileSync(join(repoRoot, "wrangler.jsonc"), "utf8")) as HostedConfig;
  const host = new URL(appUrl).hostname;
  const kept = keptIds(join(outDir, "wrangler.jsonc"), opts.accountId.trim(), name);

  const config = {
    ...hosted,
    name,
    account_id: opts.accountId.trim(),
    main: posixRel(outDir, join(repoRoot, hosted.main)),
    build: { command: "npm run build", cwd: posixRel(outDir, join(repoRoot, "apps/web")) },
    assets: { directory: posixRel(outDir, join(repoRoot, hosted.assets.directory)) },
    workers_dev: host.endsWith(".workers.dev"),
    ...(host.endsWith(".workers.dev") ? {} : { routes: [{ pattern: host, custom_domain: true }] }),
    vars: {
      ...hosted.vars,
      ...kept.vars,
      APP_URL: appUrl,
      AIR_GAPPED: opts.airGapped ? "1" : "0",
      POOL_LIMITS: kept.vars?.POOL_LIMITS ?? "off",
    },
    d1_databases: [
      {
        binding: "DB",
        database_name: dbName,
        database_id: kept.databaseId ?? "__D1_ID__",
        migrations_dir: posixRel(outDir, join(repoRoot, hosted.d1_databases[0]!.migrations_dir)),
      },
    ],
    kv_namespaces: [
      { binding: "STATS_KV", id: kept.statsKvId ?? "__STATS_KV_ID__" },
      { binding: "CANARY_KV", id: kept.canaryKvId ?? "__CANARY_KV_ID__" },
    ],
    r2_buckets: [
      { binding: "LOGPROBS", bucket_name: r2Bucket },
      { binding: "FILES", bucket_name: filesBucket },
    ],
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "wrangler.jsonc"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(outDir, "README.md"), readme({ name, appUrl, regionHint, dbName, r2Bucket, filesBucket, airGapped: opts.airGapped === true, again: `npm run create-coordinator -- --out ${JSON.stringify(outDir)} --account ${opts.accountId.trim()} --region ${regionHint} --domain ${host} --name ${name}${opts.airGapped ? " --air-gapped" : ""} --deploy` }));

  return { outDir, files: ["README.md", "wrangler.jsonc"], wranglerPath: join(outDir, "wrangler.jsonc"), appUrl, regionHint, name, dbName, r2Bucket, filesBucket, kept };
}

function readme(input: { name: string; appUrl: string; regionHint: string; dbName: string; r2Bucket: string; filesBucket: string; airGapped: boolean; again: string }): string {
  return `# ${input.name}

Your own NeuronPool, at ${input.appUrl}.

## Set Up by Hand

Adding \`--deploy\` to the setup command does steps 1 to 3 for you.

1. Create the database and storage, then paste the ids into \`wrangler.jsonc\` in place of \`__D1_ID__\`, \`__STATS_KV_ID__\` and \`__CANARY_KV_ID__\`.

   \`\`\`
   npx wrangler d1 create ${input.dbName} --location ${input.regionHint}
   npx wrangler kv namespace create STATS_KV
   npx wrangler kv namespace create CANARY_KV
   npx wrangler r2 bucket create ${input.r2Bucket}
   npx wrangler r2 bucket create ${input.filesBucket}
   \`\`\`

2. Create the tables.

   \`\`\`
   npx wrangler d1 migrations apply ${input.dbName} --remote -c wrangler.jsonc
   \`\`\`

3. Deploy.

   \`\`\`
   npx wrangler deploy -c wrangler.jsonc
   \`\`\`

4. Add a signing key, so computers can tell your server from another. It is a 32-byte random value in base64.

   \`\`\`
   openssl rand -base64 32 | npx wrangler secret put COORDINATOR_SIGNING_KEY -c wrangler.jsonc
   \`\`\`
${
  input.airGapped
    ? ""
    : `
5. To take payments, add your Stripe keys.

   \`\`\`
   npx wrangler secret put STRIPE_SECRET_KEY -c wrangler.jsonc
   npx wrangler secret put STRIPE_WEBHOOK_SECRET -c wrangler.jsonc
   \`\`\`
`
}
## Update

Pull the latest code, then run this in it. Your database, storage and settings stay, and new parts are added.

\`\`\`
npm ci
${input.again}
\`\`\`
`;
}

export function patchWranglerIds(wranglerPath: string, ids: { databaseId?: string; statsKvId?: string; canaryKvId?: string }): void {
  let text = readFileSync(wranglerPath, "utf8");
  if (ids.databaseId) text = text.replaceAll("__D1_ID__", ids.databaseId);
  if (ids.statsKvId) text = text.replaceAll("__STATS_KV_ID__", ids.statsKvId);
  if (ids.canaryKvId) text = text.replaceAll("__CANARY_KV_ID__", ids.canaryKvId);
  writeFileSync(wranglerPath, text);
}
