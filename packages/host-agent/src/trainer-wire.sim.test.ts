import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { asciiLine, startTrainer, TrainerError, TRAINER_FLAGS } from "./trainer-process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "np-wire-"));
const CODE_PAGE = "en_SG.ISO8859-1";
const SEEDS = Array.from({ length: 24 }, (_, at) => 2_401 + at);
const NAMES = ["Sam", "José", "Jōsei", "Иван", "办公室", "山田 太郎", "Zoë Müller-Ößwald", "Nguyễn Thị", "علي", "דנה", "Ελένη", "o'brien & co", "x̧̌ combining", "emoji 🙂 folder", "tab\tname"];

afterAll(() => fs.rmSync(WORK, { recursive: true, force: true }));

function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

const pythons = ["/usr/bin/python3", "python3", "python"].filter((bin, at, all) => all.indexOf(bin) === at && spawnSync(bin, ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"]).status === 0);

function readsPipesInCodePage(python: string): boolean {
  const said = spawnSync(python, ["-I", "-c", "import sys; print(sys.stdin.encoding)"], { env: { ...process.env, LC_ALL: CODE_PAGE, LANG: CODE_PAGE }, encoding: "utf8" });
  return !/utf/i.test(said.stdout);
}

const DRIVER = `
import os, sys
sys.path.insert(0, ${JSON.stringify(path.join(HERE, "..", "trainer"))})
import wire

def answer(ask):
    if ask["do"] == "look":
        with open(os.path.join(ask["folder"], "lessons.jsonl"), encoding="utf-8") as source:
            return {"found": os.path.isdir(ask["folder"]), "name": os.path.basename(ask["folder"]), "text": source.read(), "pipe": sys.stdin.encoding}
    if ask["do"] == "write":
        with open(os.path.join(ask["folder"], "made.txt"), "w") as out:
            out.write(ask["text"])
        return {}
    raise FileNotFoundError("nothing at " + ask["folder"])

wire.serve(answer, lambda error: "failed")
`;

describe("orders to the trainer on a computer whose pipes use a code page", () => {
  it("has a Python to run", () => {
    expect(pythons.length).toBeGreaterThan(0);
  });

  it("sends only plain letters down the pipe", () => {
    for (const name of NAMES) {
      const line = asciiLine({ do: "look", folder: `C:\\Users\\${name}\\AppData`, n: 1.5, deep: [{ name }] });
      expect(/^[\x20-\x7e]+\n$/.test(line), name).toBe(true);
      expect(JSON.parse(line)).toEqual({ do: "look", folder: `C:\\Users\\${name}\\AppData`, n: 1.5, deep: [{ name }] });
    }
  });

  it.each(pythons.flatMap((python) => SEEDS.map((seed) => [python, seed] as const)))("%s reads any folder name (seed %i)", async (python, seed) => {
    const random = seeded(seed);
    const script = path.join(WORK, `driver-${seed}.py`);
    fs.writeFileSync(script, DRIVER);
    const trainer = startTrainer(python, script, { ...process.env, LC_ALL: CODE_PAGE, LANG: CODE_PAGE });
    try {
      for (let round = 0; round < 6; round++) {
        const name = `${NAMES[Math.floor(random() * NAMES.length)]!}-${seed}-${round}`.normalize(random() < 0.5 ? "NFC" : "NFD");
        const folder = path.join(WORK, name);
        const text = `{"text":"${NAMES[Math.floor(random() * NAMES.length)]!} says hi"}\n`;
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, "lessons.jsonl"), text);
        const seen = await trainer.ask<{ found: boolean; name: string; text: string }>({ do: "look", folder });
        expect(seen.found, name).toBe(true);
        expect(seen.name.normalize("NFC"), name).toBe(name.normalize("NFC"));
        expect(seen.text, name).toBe(text);
        await trainer.ask({ do: "write", folder, text });
        expect(fs.readFileSync(path.join(folder, "made.txt"), "utf8"), name).toBe(text);
        const missing = await trainer.ask({ do: "open", folder }).then(
          () => null,
          (error: unknown) => error,
        );
        expect(missing).toBeInstanceOf(TrainerError);
        expect((missing as TrainerError).message.normalize("NFC"), name).toBe(`nothing at ${folder}`.normalize("NFC"));
      }
    } finally {
      await trainer.stop();
    }
  }, 60_000);

  it("is what makes it work: the same orders fail without the flag on a Python that follows the code page", async () => {
    const python = pythons.find(readsPipesInCodePage);
    if (!python) return;
    expect(TRAINER_FLAGS).toContain("utf8");
    const folder = path.join(WORK, "José-plain");
    fs.mkdirSync(folder, { recursive: true });
    const old = spawnSync(python, ["-I", "-u", "-c", "import sys, os, json\nfor line in sys.stdin:\n    print(os.path.isdir(json.loads(line)['folder']))"], {
      input: `${JSON.stringify({ folder })}\n`,
      env: { ...process.env, LC_ALL: CODE_PAGE, LANG: CODE_PAGE },
      encoding: "utf8",
    });
    expect(old.stdout.trim()).toBe("False");
  });
});
