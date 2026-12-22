import { describe, expect, it } from "vitest";
import { AccountLockBusyError, LeaseLock, withAccountLock } from "./account-lock-client";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeNamespace(lock: LeaseLock): DurableObjectNamespace {
  const stub = {
    async fetch(input: string) {
      const url = new URL(input);
      if (url.pathname === "/acquire") {
        const token = await lock.acquire();
        return token ? Response.json({ ok: true, token }) : Response.json({ ok: false }, { status: 409 });
      }
      lock.release(url.searchParams.get("token") ?? "");
      return Response.json({ ok: true });
    },
  };
  return { idFromName: (n: string) => n, get: () => stub } as unknown as DurableObjectNamespace;
}

describe("LeaseLock", () => {
  it("serializes holders FIFO", async () => {
    const ns = fakeNamespace(new LeaseLock(1_000, 1_000));
    const order: string[] = [];
    await Promise.all(
      ["a", "b", "c"].map((id) =>
        withAccountLock(ns, "acct", async () => {
          order.push(`${id}:in`);
          await sleep(5);
          order.push(`${id}:out`);
        }),
      ),
    );
    expect(order).toEqual(["a:in", "a:out", "b:in", "b:out", "c:in", "c:out"]);
  });

  it("expires a grant that is never released so the account cannot wedge", async () => {
    const lock = new LeaseLock(20, 1_000);
    const stale = await lock.acquire();
    expect(stale).toBeTruthy();
    const next = await lock.acquire();
    expect(next).toBeTruthy();
    expect(next).not.toBe(stale);
    lock.release(stale!);
    let third: string | null | undefined;
    void lock.acquire().then((t) => (third = t));
    await sleep(5);
    expect(third).toBeUndefined();
    lock.release(next!);
    await sleep(0);
    expect(third).toBeTruthy();
  });

  it("gives up waiting after the wait budget", async () => {
    const lock = new LeaseLock(1_000, 15);
    await lock.acquire();
    expect(await lock.acquire()).toBeNull();
    await expect(withAccountLock(fakeNamespace(lock), "acct", async () => 1)).rejects.toBeInstanceOf(AccountLockBusyError);
  });
});
