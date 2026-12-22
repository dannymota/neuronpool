import { timingSafeEqual } from "./crypto";

const encoder = new TextEncoder();
const BEARER = /^bearer +/i;

export function bearerOf(header: string | undefined | null): string | null {
  return header && BEARER.test(header) ? header.replace(BEARER, "").trim() : null;
}

export function bearerMatches(header: string | undefined | null, secret: string | undefined | null): boolean {
  if (!secret) return false;
  return timingSafeEqual(encoder.encode(bearerOf(header) ?? ""), encoder.encode(secret));
}
