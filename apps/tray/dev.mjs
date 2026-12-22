#!/usr/bin/env node
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function ipcPath() {
  if (process.platform === "win32") {
    const local = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "neuronpool", "data", "ipc.json");
    const roaming = path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "neuronpool", "ipc.json");
    return fs.existsSync(local) ? local : roaming;
  }
  return path.join(os.homedir(), ".neuronpool", "ipc.json");
}

function readAuth() {
  const file = ipcPath();
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const server = createServer((req, res) => {
  const remote = req.socket.remoteAddress;
  if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
    res.writeHead(403);
    res.end("loopback only");
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/__ipc.json") {
    const auth = readAuth();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(auth ?? { error: "not_running" }));
    return;
  }
  let rel = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const ext = path.extname(file);
  res.writeHead(200, { "Content-Type": MIME[ext] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  console.log(`Open http://127.0.0.1:${port}/`);
  if (!readAuth()) console.log("NeuronPool isn’t running yet. Run neuronpool serve in another window.");
});
