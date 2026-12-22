import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { verifyNvidiaToken } from "./nvidia";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const load = (name: string) => JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { token: string };

describe("verifyNvidiaToken", () => {
  it("verifies a recorded NRAS token in CC mode", () => {
    const { token } = load("nvidia-valid.json");
    expect(verifyNvidiaToken(token, { nowSec: 1_800_000_000 })).toEqual({
      ok: true,
      tier: "hardware",
      reason: "ok",
      gpu_type: "H100",
    });
  });

  it("rejects an expired recorded token", () => {
    const { token } = load("nvidia-expired.json");
    expect(verifyNvidiaToken(token, { nowSec: 1_800_000_000 })).toEqual({
      ok: false,
      tier: "software",
      reason: "expired",
    });
  });
});
