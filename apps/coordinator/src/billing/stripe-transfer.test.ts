import { describe, expect, it } from "vitest";
import { payableCents, transferToConnectWithRetry, type StripeHttp } from "./stripe";

function scripted(steps: Array<number | "throw">): { http: StripeHttp; keys: string[] } {
  const keys: string[] = [];
  let i = 0;
  const http: StripeHttp = async (_path, init) => {
    keys.push(String((init.headers as Record<string, string>)["Idempotency-Key"]));
    const step = steps[Math.min(i++, steps.length - 1)];
    if (step === "throw") throw new Error("network reset");
    if (step === 200) return Response.json({ id: "tr_1" });
    return Response.json({ error: { message: `status_${step}` } }, { status: step });
  };
  return { http, keys };
}

describe("transferToConnectWithRetry", () => {
  const base = { destination: "acct_1", amountCents: 1234, idempotencyKey: "cashout:a:1" };

  it("retries ambiguous failures with the same idempotency key", async () => {
    const flaky = scripted(["throw", 502, 200]);
    expect(await transferToConnectWithRetry({ ...base, http: flaky.http }, [0, 0])).toEqual({ id: "tr_1" });
    expect(flaky.keys).toEqual(["cashout:a:1", "cashout:a:1", "cashout:a:1"]);
  });

  it("returns a definitive Stripe rejection without retrying", async () => {
    const rejected = scripted([400, 200]);
    expect(await transferToConnectWithRetry({ ...base, http: rejected.http })).toEqual({ error: "status_400", refused: true });
    expect(rejected.keys).toHaveLength(1);
  });

  it("never calls a reused key refused, because the first try may have paid", async () => {
    const http: StripeHttp = async () => Response.json({ error: { type: "idempotency_error", message: "reused" } }, { status: 400 });
    expect(await transferToConnectWithRetry({ ...base, http }, [0])).toEqual({ error: "reused", refused: false });
  });

  it("gives up after the attempt budget", async () => {
    const down = scripted([503]);
    expect(await transferToConnectWithRetry({ ...base, http: down.http }, [0])).toEqual({ error: "status_503", refused: false });
    expect(down.keys).toHaveLength(2);
  });
});

describe("payableCents", () => {
  it("pays whole cents and leaves the sub-cent remainder in the balance", () => {
    expect(payableCents(12_345_678)).toEqual({ cents: 1234, microusd: 12_340_000 });
    expect(payableCents(9_999)).toEqual({ cents: 0, microusd: 0 });
  });
});
