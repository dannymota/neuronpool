export const HOST_ID_HEADER = "X-NeuronPool-Host-Id";
export const ATTEMPT_HEADER = "X-NeuronPool-Attempt";

export const LINK_PING = "ping";
export const LINK_PONG = "pong";
export const LINK_RING = "ring";
export const LINK_PING_MS = 20_000;
export const LINK_QUIET_MS = 50_000;
export const LINK_RETURN_MS = 5_000;
export const LINKED_HEARTBEAT_MS = 60_000;

export const LINE_PING_MS = 4_000;
export const LINE_QUIET_MS = 12_000;
export const LINE_RETURN_MS = 4_000;

export type SealedPiece = { epk: string; nonce: string; ct: string };
export type LinePiece = { words: string } | { sealed: SealedPiece };

const THOUGHT = "\u0001thought\u0002";
export const asThought = (text: string): string => `${THOUGHT}${text}`;
export const thoughtIn = (piece: string): string | null => (piece.startsWith(THOUGHT) ? piece.slice(THOUGHT.length) : null);

export type LineNews = { from: number } | { stop: true };

export function readLineNews(text: string): LineNews | null {
  try {
    const news = JSON.parse(text) as Partial<{ from: unknown; stop: unknown }>;
    if (news.stop === true) return { stop: true };
    return Number.isSafeInteger(news.from) && Number(news.from) >= 0 ? { from: Number(news.from) } : null;
  } catch {
    return null;
  }
}
