import { afterEach, describe, expect, it } from "vitest";
import {
  hashPassword,
  PBKDF2_ITERATIONS,
  verifyPassword,
  WEBCYPTO_PBKDF2_MAX_ITERATIONS,
} from "./crypto";

const originalDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);

function installWorkersPbkdf2Cap(): void {
  crypto.subtle.deriveBits = (async (algorithm, key, length) => {
    const iterations = (algorithm as { iterations?: number }).iterations ?? 0;
    if (iterations > WEBCYPTO_PBKDF2_MAX_ITERATIONS) {
      throw new DOMException(
        "Pbkdf2 failed: iteration counts above 100000 are not supported",
        "OperationError",
      );
    }
    return originalDeriveBits(algorithm, key, length);
  }) as typeof crypto.subtle.deriveBits;
}

afterEach(() => {
  crypto.subtle.deriveBits = originalDeriveBits;
});

describe("password PBKDF2", () => {
  it("writes a 600k hash that verifies", async () => {
    const stored = await hashPassword("password1234");
    expect(stored.startsWith(`pbkdf2$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(await verifyPassword("password1234", stored)).toBe(true);
    expect(await verifyPassword("wrong-password", stored)).toBe(false);
  });

  it("falls back to noble when WebCrypto rejects >100k iterations", async () => {
    installWorkersPbkdf2Cap();
    const stored = await hashPassword("password1234");
    expect(stored.startsWith(`pbkdf2$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(await verifyPassword("password1234", stored)).toBe(true);
  });

  it("verifies a WebCrypto 600k hash after the Workers cap is installed", async () => {
    const stored = await hashPassword("legacypassword");
    expect(stored.startsWith(`pbkdf2$${PBKDF2_ITERATIONS}$`)).toBe(true);
    installWorkersPbkdf2Cap();
    expect(await verifyPassword("legacypassword", stored)).toBe(true);
  });
});
