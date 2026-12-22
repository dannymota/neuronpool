import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const target = path.join(root, "THIRD_PARTY_NOTICES.md");
const ALLOWED = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "(AFL-2.1 OR BSD-3-Clause)"]);
const STYLES = ["tailwindcss", "tw-animate-css", "shadcn"];

const SHIPPED = [
  { name: "Computer program", entries: ["packages/host-agent/src/cli.ts"], platform: "node" },
  { name: "Server", entries: ["apps/coordinator/src/index.ts"], platform: "node" },
  { name: "Website", entries: ["apps/web/src/client.tsx", ...readdirSync(path.join(root, "apps/web/src/pages")).filter((name) => name.endsWith(".tsx")).map((name) => `apps/web/src/pages/${name}`)], platform: "browser" },
];

const aliases = { name: "aliases", setup: (bundler) => bundler.onResolve({ filter: /^@\// }, ({ path: asked, ...from }) => bundler.resolve(`./${asked.slice(2)}`, { kind: from.kind, resolveDir: path.join(root, "apps/web/src") })) };

async function packagesIn({ entries, platform }) {
  const { metafile } = await build({
    entryPoints: entries.map((entry) => path.join(root, entry)),
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    outdir: "dist",
    format: "esm",
    platform,
    jsx: "automatic",
    external: ["cloudflare:*", "node:*"],
    loader: { ".md": "text", ".sh": "text", ".ps1": "text", ".css": "empty" },
    plugins: [aliases],
    logLevel: "error",
  });
  const used = Object.values(metafile.outputs).flatMap((output) => Object.entries(output.inputs).filter(([, { bytesInOutput }]) => bytesInOutput > 0).map(([file]) => file));
  return new Set(used.flatMap((file) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1] ?? []));
}

function licenseText(folder) {
  const file = readdirSync(folder).filter((name) => /^(licen[cs]e|copying)/i.test(name)).sort()[0];
  const notice = readdirSync(folder).find((name) => /^notice/i.test(name));
  return [file, notice].filter(Boolean).map((name) => readFileSync(path.join(folder, name), "utf8").replace(/\r\n/g, "\n").trim()).join("\n\n");
}

const where = new Map();
for (const part of SHIPPED) for (const folder of await packagesIn(part)) where.set(folder, [...(where.get(folder) ?? []), part.name]);
for (const name of STYLES) where.set(`node_modules/${name}`, [...new Set([...(where.get(`node_modules/${name}`) ?? []), "Website"])]);

const packages = [...where].map(([folder, parts]) => {
  const about = JSON.parse(readFileSync(path.join(root, folder, "package.json"), "utf8"));
  const text = licenseText(path.join(root, folder));
  if (!ALLOWED.has(about.license)) throw new Error(`${about.name} has the license ${about.license}, which nobody has checked`);
  return { name: about.name, version: about.version, license: about.license, parts, text };
}).sort((a, b) => (a.name < b.name ? -1 : 1));

for (const one of packages) one.text ||= packages.find((other) => other.text && other.license === one.license && one.name.startsWith("@") && other.name.split("/")[0] === one.name.split("/")[0])?.text ?? "";
const bare = packages.filter(({ text }) => !text).map(({ name }) => name);
if (bare.length > 0) throw new Error(`No license text for ${bare.join(", ")}`);
const texts = new Map();
for (const one of packages) if (one.text) texts.set(one.text, [...(texts.get(one.text) ?? []), one.name]);

const page = `# Third-Party Notices

NeuronPool is under the [MIT license](LICENSE). It includes the software below, under its own licenses. \`node scripts/release/third-party-notices.mjs\` writes this file.

| Package | Version | License | Included in |
| --- | --- | --- | --- |
${packages.map(({ name, version, license, parts }) => `| ${name} | ${version} | ${license} | ${parts.join(", ")} |`).join("\n")}

## Bun

The program for Mac, Linux and Windows is built with [Bun](https://bun.sh) and contains its runtime. Bun is under the MIT license and links JavaScriptCore, which is under the LGPL 2, along with other libraries. [Bun's license page](https://github.com/oven-sh/bun/blob/main/LICENSE.md) lists each one and says how to rebuild Bun with a changed copy. The source and build steps of NeuronPool are in this repository, in \`packages/host-agent/build.mjs\`.

## Docker Image

The image starts from the official Node.js image and adds Wrangler and Miniflare. Their license files, and those of the packages they use, are in \`/app/node_modules\` and \`/usr/share/doc\` inside the image.

## License Texts

${[...texts].map(([text, names]) => `### ${names.join(", ")}\n\n\`\`\`text\n${text}\n\`\`\``).join("\n\n")}
`;

if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== page) {
    console.error("THIRD_PARTY_NOTICES.md is out of date. Run node scripts/release/third-party-notices.mjs");
    process.exit(1);
  }
} else {
  writeFileSync(target, page);
  console.log(`${packages.length} packages`);
}
