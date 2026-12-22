import { createInterface } from "node:readline/promises";
import process from "node:process";
import { normalizeRegion, parseArgs, REGION_HINTS, type ParsedArgs, type RegionHint } from "./args";
import { provisionCloudflare, type CommandRunner } from "./provision";
import { scaffold } from "./scaffold";

export type RunIo = {
  log: (message: string) => void;
  error: (message: string) => void;
  prompt?: (question: string) => Promise<string>;
  runCommand?: CommandRunner;
};

const HELP = [
  "Set up your own NeuronPool on Cloudflare.",
  "",
  "  npm run create-coordinator -- [folder] --account ID --region REGION --domain HOST [--deploy]",
  "",
  "  --account ID      Your Cloudflare account id",
  "  --region REGION   Where the database lives: " + REGION_HINTS.join(", ") + " (or us, eu, asia, au)",
  "  --domain HOST     The address people will use, such as pool.example.com",
  "  --name NAME       Name of the Worker (starts as neuronpool)",
  "  --out FOLDER      Where to write the settings (starts as ./neuronpool-coordinator)",
  "  --air-gapped      Never call Stripe, OpenRouter, Hugging Face or Rekor. Turns model search off",
  "  --deploy          Create the database and storage, then deploy",
  "  --yes             Ask no questions",
].join("\n");

async function defaultPrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function resolveInput(args: ParsedArgs, io: RunIo): Promise<{
  account: string;
  region: RegionHint;
  domain: string;
  name: string;
  out: string;
  airGapped: boolean;
  deploy: boolean;
}> {
  const ask = io.prompt ?? defaultPrompt;
  const needPrompt = !args.yes && (!args.account || !args.region || !args.domain);

  let account = args.account ?? "";
  let region = args.region;
  let domain = args.domain ?? "";

  if (needPrompt) {
    if (!account) account = await ask("Cloudflare account id: ");
    if (!region) {
      region = normalizeRegion(await ask(`Region hint [${REGION_HINTS.join("|")}]: `));
    }
    if (!domain) domain = await ask("Public domain or URL: ");
  }

  if (!account || !region || !domain) {
    throw Object.assign(
      new Error("Add --account, --region and --domain, or leave out --yes to be asked for them."),
      { exitCode: 2 },
    );
  }

  return {
    account,
    region,
    domain,
    name: args.name?.trim() || "neuronpool",
    out: args.out?.trim() || "./neuronpool-coordinator",
    airGapped: args.airGapped,
    deploy: args.deploy,
  };
}

export async function run(argv: string[], io: RunIo = { log: console.log, error: console.error }): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (args.help) {
    io.log(HELP);
    return 0;
  }

  try {
    const input = await resolveInput(args, io);
    const result = scaffold({
      outDir: input.out,
      accountId: input.account,
      region: input.region,
      domain: input.domain,
      name: input.name,
      airGapped: input.airGapped,
    });
    io.log(`Wrote ${result.files.join(" and ")} to ${result.outDir}`);

    if (input.deploy) {
      const runCommand = io.runCommand;
      if (!runCommand) {
        io.error("Wrangler is missing. Run npm install, then try again.");
        return 2;
      }
      io.log("Creating the database and storage, then deploying. This takes a few minutes.");
      await provisionCloudflare({
        outDir: result.outDir,
        regionHint: result.regionHint,
        name: result.name,
        dbName: result.dbName,
        r2Bucket: result.r2Bucket,
        filesBucket: result.filesBucket,
        kept: result.kept,
        run: runCommand,
      });
      io.log(`Your NeuronPool is at ${result.appUrl}`);
    } else {
      io.log(`Next, follow the steps in ${result.outDir}/README.md`);
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.error(message);
    const exitCode = (err as { exitCode?: number }).exitCode;
    return typeof exitCode === "number" ? exitCode : 1;
  }
}
