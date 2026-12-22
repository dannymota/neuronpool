import { DurableObject } from "cloudflare:workers";
import { countInWindow, API_KEY_RATE_WINDOW_SEC, quotaWindowId, type WindowCount } from "../rate-limit";
import { LeaseLock } from "./account-lock-client";

const COUNT = "count";
const COUNT_KEPT_MS = 2 * API_KEY_RATE_WINDOW_SEC * 1000;

export class AccountLock extends DurableObject {
  private lock = new LeaseLock();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/acquire") {
      const token = await this.lock.acquire();
      return token ? Response.json({ ok: true, token }) : Response.json({ ok: false, error: "lock_busy" }, { status: 409 });
    }
    if (url.pathname === "/release") {
      this.lock.release(url.searchParams.get("token") ?? "");
      return Response.json({ ok: true });
    }
    if (url.pathname === "/count") {
      const held = this.ctx.storage.kv.get<WindowCount>(COUNT);
      const next = countInWindow(held, Number(url.searchParams.get("n")), url.searchParams.get("window") ?? "");
      this.ctx.storage.kv.put(COUNT, next);
      if (held?.windowId !== next.windowId) await this.ctx.storage.setAlarm(Date.now() + COUNT_KEPT_MS);
      return Response.json({ n: next.n });
    }
    return new Response("not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const held = this.ctx.storage.kv.get<WindowCount>(COUNT);
    if (held && Number(held.windowId) >= Number(quotaWindowId(Date.now()))) await this.ctx.storage.setAlarm(Date.now() + COUNT_KEPT_MS);
    else await this.ctx.storage.deleteAll();
  }
}
