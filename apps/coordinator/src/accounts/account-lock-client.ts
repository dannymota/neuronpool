export const ACCOUNT_LOCK_TTL_MS = 60_000;
export const ACCOUNT_LOCK_WAIT_MS = 30_000;

export class AccountLockBusyError extends Error {
  constructor(accountId: string) {
    super(`account_lock_busy:${accountId}`);
  }
}

export async function withAccountLock<T>(
  ns: DurableObjectNamespace | undefined,
  accountId: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!ns) return fn();
  const stub = ns.get(ns.idFromName(accountId));
  const res = await stub.fetch("https://account-lock/acquire");
  const body = (await res.json().catch(() => ({}))) as { token?: string };
  if (!res.ok || !body.token) throw new AccountLockBusyError(accountId);
  try {
    return await fn();
  } finally {
    await stub.fetch(`https://account-lock/release?token=${encodeURIComponent(body.token)}`);
  }
}

type Waiter = { resolve: (token: string | null) => void; timer: ReturnType<typeof setTimeout> };

export class LeaseLock {
  private holder: { token: string; expiry: ReturnType<typeof setTimeout> } | null = null;
  private waiters: Waiter[] = [];

  constructor(
    private readonly ttlMs = ACCOUNT_LOCK_TTL_MS,
    private readonly waitMs = ACCOUNT_LOCK_WAIT_MS,
  ) {}

  acquire(): Promise<string | null> {
    if (!this.holder) return Promise.resolve(this.grant());
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          resolve(null);
        }, this.waitMs),
      };
      this.waiters.push(waiter);
    });
  }

  release(token: string): void {
    if (!this.holder || this.holder.token !== token) return;
    clearTimeout(this.holder.expiry);
    this.holder = null;
    const next = this.waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(this.grant());
    }
  }

  private grant(): string {
    const token = crypto.randomUUID();
    const expiry = setTimeout(() => this.release(token), this.ttlMs);
    this.holder = { token, expiry };
    return token;
  }
}
