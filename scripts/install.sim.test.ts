import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { deriveReleaseKeypair, signManifest } from "./release/sign-manifest.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "install.sh");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const PROGRAM = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/ran"\n[ "$1" != "${FAILS_AT:-}" ]\n';
const HARM = ["none", "program", "list", "signature", "other_key", "unsigned", "no_list", "no_program"] as const;

describe.skipIf(process.platform === "win32")("installing from a release", () => {
  it.each(Array.from({ length: 96 }, (_, index) => 2_101 + index))("installs a sound release and nothing else (seed %i)", (seed) => {
    const random = seeded(seed);
    const harm = HARM[seed % HARM.length]!;
    const keyed = random() < 0.75;
    const newOpenssl = random() < 0.5;
    const token = random() < 0.5;
    const pool = random() < 0.5;
    const watched = random() < 0.6;
    const signedIn = random() < 0.3;
    const elsewhere = signedIn && random() < 0.4;
    const failsAt = watched && !token && random() < 0.4 ? (["login", "pool", "install-service"] as const)[Math.floor(random() * 3)]! : "";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-install-sim-"));
    dirs.push(root);
    const [release, tools, home] = ["release", "tools", "home"].map((name) => path.join(root, name)) as [string, string, string];
    for (const dir of [release, tools, home]) fs.mkdirSync(dir);

    const key = randomBytes(32).toString("base64");
    const sha = createHash("sha256").update(PROGRAM).digest("hex");
    const others = ["linux-arm64", "darwin-arm64"].map((platform) => ({ platform, sha256: randomBytes(32).toString("hex") }));
    const builds = [...others, random() < 0.5 ? { platform: "linux-x64", sha256: sha } : { sha256: sha, platform: "linux-x64" }];
    let list = JSON.stringify({ version: "0.1.0", builds }, null, random() < 0.5 ? 2 : 0);
    let { signatureB64: signature } = signManifest(harm === "other_key" ? randomBytes(32).toString("base64") : key, list);
    if (harm === "list") list = list.replace('"0.1.0"', '"0.1.1"');
    if (harm === "signature") {
      const bytes = Buffer.from(signature, "base64");
      bytes[Math.floor(random() * 64)]! ^= 1 << Math.floor(random() * 8);
      signature = bytes.toString("base64");
    }
    if (harm !== "no_program") fs.writeFileSync(path.join(release, "neuronpool-linux-x64"), harm === "program" ? `${PROGRAM}# more\n` : PROGRAM);
    if (harm !== "no_list") fs.writeFileSync(path.join(release, "manifest.json"), list);
    if (harm !== "unsigned") fs.writeFileSync(path.join(release, "manifest.sig"), `${signature}\n`);

    fs.writeFileSync(path.join(tools, "curl"), `#!/bin/sh\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done\ncp "${release}/\${1##*/}" "$out" 2>/dev/null || { echo "curl: (22) 404" >&2; exit 22; }\n`, { mode: 0o755 });
    if (!newOpenssl) fs.writeFileSync(path.join(tools, "openssl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const own = seed % 3 === 0;
    const script = own ? path.join(root, "home", "install.sh") : SCRIPT;
    if (own) fs.writeFileSync(script, fs.readFileSync(SCRIPT, "utf8").replaceAll("https://neuronpool.org", "https://pool.test"));
    const server = own ? "https://pool.test" : "https://neuronpool.org";
    if (signedIn) {
      fs.mkdirSync(path.join(home, ".neuronpool"));
      fs.writeFileSync(path.join(home, ".neuronpool", "config.json"), JSON.stringify({ apiUrl: elsewhere ? "https://other.test" : server, hostToken: "ht-old" }, null, 2));
    }
    const ran = spawnSync("sh", [script, ...(token ? ["--token", "ht-test"] : []), ...(pool ? ["--pool", "CODE"] : [])], {
      encoding: "utf8",
      env: { PATH: `${tools}:${process.env.PATH}`, HOME: home, TMPDIR: root, SHELL: "/bin/bash", NP_UNAME_S: "Linux", NP_UNAME_M: "x86_64", FAILS_AT: failsAt, ...(watched ? { NP_WATCHED: "1" } : {}), ...(keyed ? { NEURONPOOL_RELEASE_PUBKEY: deriveReleaseKeypair(key).publicKeyB64 } : {}) },
    });
    const said = `${ran.stdout}${ran.stderr}`;
    const story = `seed ${seed} harm=${harm} keyed=${keyed} openssl=${newOpenssl} token=${token} pool=${pool} watched=${watched} signedIn=${signedIn} elsewhere=${elsewhere} fails=${failsAt}: ${said}`;
    const sound = harm === "none" || (!keyed && ["list", "signature", "other_key", "unsigned"].includes(harm));

    const ready = signedIn && !elsewhere;
    const stuck = !token && watched && !ready && failsAt === "login";
    expect(ran.status === 0, story).toBe(sound && !stuck);
    expect(fs.existsSync(path.join(home, ".neuronpool", "bin", "neuronpool")), story).toBe(sound);
    expect(fs.existsSync(path.join(home, ".bashrc")), story).toBe(sound);
    expect(fs.readdirSync(root).sort(), story).toEqual(["home", "release", "tools"]);
    if (!sound) {
      expect(said, story).toMatch(/not installed|no NeuronPool release|sha256 mismatch/);
      return;
    }
    const calls = fs.existsSync(path.join(home, "ran")) ? fs.readFileSync(path.join(home, "ran"), "utf8").trim().split("\n") : [];
    const join = pool ? ["pool join --code CODE"] : [];
    const expected = token
      ? [`login --token ht-test --api ${server}`, ...join, "install-service"]
      : !watched
        ? ready ? ["install-service"] : []
        : stuck
          ? [`login --api ${server}`]
          : [...(ready ? [] : [`login --api ${server}`]), ...join, "install-service", "serve"];
    expect(calls, story).toEqual(expected);
    const told = !token && !calls.includes("serve") && !(ready && !watched);
    expect(said.includes(`Sign in: ~/.neuronpool/bin/neuronpool login --api ${server}\n`), story).toBe(told);
    expect(said.includes("~/.neuronpool/bin/neuronpool pool join --code CODE"), story).toBe(pool && (told || (failsAt === "pool" && calls.includes("serve"))));
  });

  it.each([
    ["no release", "exit 22", {}, "no NeuronPool release is published yet"],
    ["no internet", "exit 6", {}, "Check the internet connection"],
    ["a full disk", "exit 23", {}, "Check the internet connection and the free disk space"],
    ["Alpine", "exit 1", { NP_MUSL: "1" }, "Debian or Ubuntu"],
  ])("says what stopped it: %s", (_, curl, env, says) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-install-why-"));
    dirs.push(root);
    fs.writeFileSync(path.join(root, "curl"), `#!/bin/sh\n${curl}\n`, { mode: 0o755 });
    const ran = spawnSync("sh", [SCRIPT], { encoding: "utf8", env: { PATH: `${root}:${process.env.PATH}`, HOME: root, TMPDIR: root, SHELL: "/bin/bash", NP_UNAME_S: "Linux", NP_UNAME_M: "x86_64", ...env } });
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(says);
    if (says !== "no NeuronPool release is published yet") expect(ran.stderr).not.toContain("no NeuronPool release");
  });

  it.each([
    ["Darwin", "/bin/zsh", [], [".zshrc", ".profile"]],
    ["Darwin", "/bin/bash", [], [".profile"]],
    ["Darwin", "/bin/bash", [".bash_profile"], [".bash_profile", ".profile"]],
    ["Linux", "/bin/bash", [], [".bashrc", ".profile"]],
    ["Linux", "/usr/bin/fish", [], [".config/fish/conf.d/neuronpool.fish", ".profile"]],
  ] as const)("puts the program where %s with %s finds it", (system, shell, has, expected) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-install-path-"));
    dirs.push(root);
    for (const name of has) fs.writeFileSync(path.join(root, name), "");
    for (const place of [undefined, path.join(root, "my apps")]) {
      const env = { PATH: process.env.PATH, HOME: root, SHELL: shell, NP_UNAME_S: system, NP_UNAME_M: "arm64", ...(place ? { NEURONPOOL_HOME: place } : {}) };
      const ran = spawnSync("sh", [SCRIPT, "--dry-run"], { encoding: "utf8", env });
      expect([...ran.stdout.matchAll(/would append PATH to (.*)/g)].map((found) => path.relative(root, found[1]!)), ran.stderr).toEqual(expected);
    }
  });
});
