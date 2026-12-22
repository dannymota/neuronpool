import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultStripeHttp } from "./stripe";

describe("defaultStripeHttp", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps headers passed as a Headers instance (Content-Type, Idempotency-Key) and adds the bearer", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response("{}", { status: 200 });
    });
    const http = defaultStripeHttp("sk_test_x");
    await http("/v1/transfers", {
      method: "POST",
      headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": "idem-1" }),
      body: "amount=1",
    });
    const h = new Headers(seen[0]!.init.headers);
    expect(seen[0]!.url).toBe("https://api.stripe.com/v1/transfers");
    expect(h.get("Authorization")).toBe("Bearer sk_test_x");
    expect(h.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(h.get("Idempotency-Key")).toBe("idem-1");
  });

  it("keeps plain-object headers and a caller-supplied bearer", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response("{}", { status: 200 });
    });
    await defaultStripeHttp("sk_test_x")("/v1/x", { method: "POST", headers: { Authorization: "Bearer other", "Content-Type": "a/b" } });
    const h = new Headers(seen[0]!.headers);
    expect(h.get("Authorization")).toBe("Bearer other");
    expect(h.get("Content-Type")).toBe("a/b");
  });
});
