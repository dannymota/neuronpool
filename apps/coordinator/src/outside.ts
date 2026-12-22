import type { Bindings } from "./types";

type OutsideEnv = Partial<Pick<Bindings, "ALLOW_PRIVATE_ADDRESSES" | "OUTSIDE">>;

const LONGEST_REDIRECT_CHAIN = 3;
const INSIDE_NAMES = new Set(["localhost", "localdomain", "local", "internal", "intranet", "lan", "home", "corp", "private", "arpa", "onion"]);

const INSIDE_V4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];

function v4Number(address: string): number {
  return address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
}

function insideV4(address: string): boolean {
  const value = v4Number(address);
  return INSIDE_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(value / size) === Math.floor(v4Number(base) / size);
  });
}

function insideV6(address: string): boolean {
  const [first = "", second = ""] = address.split(":");
  const head = Number.parseInt(first || "0", 16);
  const next = Number.parseInt(second || "0", 16);
  const global = head >= 0x2000 && head <= 0x3fff;
  return !global || head === 0x2002 || (head === 0x2001 && (next < 0x200 || next === 0xdb8));
}

function insideHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) return insideV6(host.slice(1, -1));
  if (/^\d+(\.\d+){3}$/.test(host)) return insideV4(host);
  const labels = host.split(".");
  return labels.length < 2 || INSIDE_NAMES.has(labels.at(-1)!);
}

export function allowsPrivateAddresses(env: OutsideEnv | undefined | null): boolean {
  return ["1", "true", "yes", "on"].includes((env?.ALLOW_PRIVATE_ADDRESSES ?? "").trim().toLowerCase());
}

export function outsideAddress(raw: string, env: OutsideEnv | undefined | null): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password) return null;
  if (allowsPrivateAddresses(env)) return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  return url.protocol === "https:" && !insideHost(url.hostname) ? url : null;
}

export class OutsideAddressError extends Error {
  constructor() {
    super("address_refused");
    this.name = "OutsideAddressError";
  }
}

export const OUTSIDE_WAIT_MS = 15_000;

export const timedFetch =
  (reach: typeof fetch = (input, init) => fetch(input, init)): typeof fetch =>
  (input, init) =>
    reach(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(OUTSIDE_WAIT_MS) });

export function outsideFetch(env: OutsideEnv | undefined | null, base?: typeof fetch): typeof fetch {
  const guarded = env?.OUTSIDE && !allowsPrivateAddresses(env) ? env.OUTSIDE : null;
  const reach: typeof fetch = base ?? (guarded ? (input, init) => guarded.fetch(input as string, init as never) as unknown as Promise<Response> : (input, init) => fetch(input, init));
  return async (input, asked) => {
    const init: RequestInit = { ...asked, signal: asked?.signal ?? AbortSignal.timeout(OUTSIDE_WAIT_MS) };
    let url = outsideAddress(String(input), env);
    const mayFollow = (init.method ?? "GET") === "GET" && !new Headers(init.headers).has("authorization");
    for (let hop = 0; url && hop <= LONGEST_REDIRECT_CHAIN; hop++) {
      const res = await reach(url.toString(), { ...init, redirect: "manual" });
      const next = res.headers.get("location");
      if (!mayFollow || !next || res.status < 300 || res.status > 399) return res;
      await res.body?.cancel();
      url = URL.canParse(next, url) ? outsideAddress(new URL(next, url).toString(), env) : null;
    }
    throw new OutsideAddressError();
  };
}
