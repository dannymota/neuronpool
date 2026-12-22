import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));

function filesByPage(): Plugin {
  return {
    name: "files-by-page",
    enforce: "post",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((file) => file.type === "chunk");
      const needs = (name: string, seen = new Set<string>()): Set<string> => {
        if (seen.has(name)) return seen;
        seen.add(name);
        for (const next of chunks.find((chunk) => chunk.fileName === name)?.imports ?? []) needs(next, seen);
        return seen;
      };
      const pages = chunks.flatMap((chunk) => {
        const page = /\/src\/pages\/([^/]+)\.tsx$/.exec(chunk.facadeModuleId ?? "")?.[1];
        return page ? [[page, [...needs(chunk.fileName)]] as const] : [];
      });
      const files = {
        entry: chunks.find((chunk) => chunk.isEntry)?.fileName,
        style: Object.keys(bundle).find((name) => name.endsWith(".css")),
        pages: Object.fromEntries(pages),
      };
      this.emitFile({ type: "asset", fileName: "files.json", source: JSON.stringify(files) });
    },
  };
}

export default defineConfig({
  root: here,
  base: "/_app/",
  plugins: [react(), tailwindcss(), filesByPage()],
  resolve: {
    alias: {
      "@": path.join(here, "src"),
      "@neuronpool/shared": path.join(here, "../../packages/shared/src/index.ts"),
    },
  },
  build: {
    cssCodeSplit: false,
    outDir: path.join(here, "dist/_app"),
    emptyOutDir: true,
    assetsDir: "",
    rollupOptions: {
      input: path.join(here, "src/client.tsx"),
      output: {
        entryFileNames: "chunk/[name]-[hash].js",
        chunkFileNames: "chunk/[name]-[hash].js",
        assetFileNames: "asset/[name]-[hash][extname]",
      },
    },
  },
});
