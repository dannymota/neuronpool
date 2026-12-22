export const REGION_HINTS = ["enam", "wnam", "weur", "eeur", "apac", "oc"] as const;
export type RegionHint = (typeof REGION_HINTS)[number];

const REGION_ALIASES: Record<string, RegionHint> = {
  enam: "enam",
  "us-east": "enam",
  us: "enam",
  east: "enam",
  wnam: "wnam",
  "us-west": "wnam",
  west: "wnam",
  weur: "weur",
  eu: "weur",
  europe: "weur",
  "eu-west": "weur",
  eeur: "eeur",
  "eu-east": "eeur",
  apac: "apac",
  asia: "apac",
  oc: "oc",
  oceania: "oc",
  au: "oc",
};

export type ParsedArgs = {
  help: boolean;
  yes: boolean;
  deploy: boolean;
  airGapped: boolean;
  account?: string;
  region?: RegionHint;
  domain?: string;
  name?: string;
  out?: string;
};

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function normalizeRegion(raw: string): RegionHint {
  const key = raw.trim().toLowerCase();
  const hint = REGION_ALIASES[key];
  if (!hint) {
    throw new Error(
      `unknown region ${JSON.stringify(raw)}; use one of ${REGION_HINTS.join("|")} (aliases: us, eu, asia, au)`,
    );
  }
  return hint;
}

export function toAppUrl(domain: string): string {
  const trimmed = domain.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/$/, "");
  return `https://${trimmed}`;
}

export function parseArgs(argv: string[]): ParsedArgs {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true, yes: false, deploy: false, airGapped: false };
  }

  const regionRaw = flag(argv, "--region");
  const outFlag = flag(argv, "--out") ?? flag(argv, "--dir");
  const valueFlags = new Set(["--account", "--region", "--domain", "--name", "--out", "--dir"]);
  const skip = new Set<number>();
  for (let i = 0; i < argv.length; i++) {
    if (valueFlags.has(argv[i] ?? "")) skip.add(i + 1);
  }
  const positional = argv.find((a, i) => !a.startsWith("-") && !skip.has(i));

  return {
    help: false,
    yes: argv.includes("--yes") || argv.includes("-y"),
    deploy: argv.includes("--deploy"),
    airGapped: argv.includes("--air-gapped"),
    account: flag(argv, "--account"),
    region: regionRaw !== undefined ? normalizeRegion(regionRaw) : undefined,
    domain: flag(argv, "--domain"),
    name: flag(argv, "--name"),
    out: outFlag ?? positional,
  };
}
