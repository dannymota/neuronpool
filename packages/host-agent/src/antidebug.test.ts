import { describe, expect, it } from "vitest";
import { applyAntiDebugGuard, PT_DENY_ATTACH_ENV } from "./antidebug";

describe("applyAntiDebugGuard", () => {
  it("is a no-op and inactive on Linux", () => {
    const status = applyAntiDebugGuard({
      platform: "linux",
      env: { [PT_DENY_ATTACH_ENV]: "1" },
    });
    expect(status).toEqual({ active: false, platform: "linux" });
  });

  it("is a no-op and inactive on Windows", () => {
    const status = applyAntiDebugGuard({
      platform: "win32",
      env: { [PT_DENY_ATTACH_ENV]: "1" },
    });
    expect(status.active).toBe(false);
    expect(status.platform).toBe("win32");
  });

  it("does not throw on the real host platform (CI / Linux / Windows)", () => {
    expect(() => applyAntiDebugGuard()).not.toThrow();
    const status = applyAntiDebugGuard();
    expect(status.platform).toBe(process.platform);
    if (process.platform !== "darwin") {
      expect(status.active).toBe(false);
    }
  });

  it("is inactive on macOS unless the shim actually armed the guard", () => {
    expect(applyAntiDebugGuard({ platform: "darwin", env: {} }).active).toBe(false);
    expect(applyAntiDebugGuard({ platform: "darwin", env: { [PT_DENY_ATTACH_ENV]: "0" } }).active).toBe(
      false,
    );
    expect(applyAntiDebugGuard({ platform: "darwin", env: { [PT_DENY_ATTACH_ENV]: "yes" } }).active).toBe(
      false,
    );
  });

  it("is active on macOS only when the shim set the env after ptrace succeeded", () => {
    expect(
      applyAntiDebugGuard({ platform: "darwin", env: { [PT_DENY_ATTACH_ENV]: "1" } }),
    ).toEqual({ active: true, platform: "darwin" });
  });
});
