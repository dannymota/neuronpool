import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

const TEXT_EXTS = [".md", ".sh", ".ps1"];

function textAsModule(): Plugin {
  return {
    name: "text-as-module",
    resolveId(id, importer) {
      if (!importer || !TEXT_EXTS.some((ext) => id.endsWith(ext))) return null;
      return path.resolve(path.dirname(importer), id);
    },
    load(id) {
      if (!TEXT_EXTS.some((ext) => id.endsWith(ext))) return null;
      return `export default ${JSON.stringify(fs.readFileSync(id, "utf8"))};`;
    },
  };
}

function pageFiles(): Plugin {
  const id = "\0page-files";
  return {
    name: "page-files",
    enforce: "pre",
    resolveId: (source) => (source.endsWith("/_app/files.json") ? id : null),
    load: (asked) => (asked === id ? `export default { entry: "chunk/client.js", style: "asset/style.css", pages: { home: ["chunk/home.js"] } };` : null),
  };
}

export default defineConfig({
  plugins: [textAsModule(), pageFiles()],
  test: {
    include: ["apps/coordinator/**/*.test.ts", "packages/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    setupFiles: ["apps/coordinator/src/test-setup.ts"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
  resolve: {
    alias: {
      "@neuronpool/shared": path.resolve(__dirname, "packages/shared/src/index.ts"),
      "@": path.resolve(__dirname, "apps/web/src"),
    },
  },
});
