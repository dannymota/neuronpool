import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TEXT_EXTS = [".md", ".sh", ".ps1"];

export async function load(url, context, nextLoad) {
  if (TEXT_EXTS.some((ext) => url.endsWith(ext))) {
    const source = readFileSync(fileURLToPath(url), "utf8");
    return {
      format: "module",
      shortCircuit: true,
      source: `export default ${JSON.stringify(source)};`,
    };
  }
  return nextLoad(url, context);
}
