export const PACK_EMBEDDINGS_ABOVE = 4_096;
export const PACKED_NUMBERS_MOST = 8_000_000;
const CHUNK = 0x6000;
const FLOAT_BYTES = 4;
const FLOAT_DIGITS = 9;

export type PackedEmbeddings = { dimensions: number; count: number; floats: string };

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += CHUNK) text += btoa(String.fromCharCode(...bytes.subarray(at, at + CHUNK)));
  return text;
}

function fromBase64(text: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

export function packEmbeddings(rows: ReadonlyArray<{ embedding: number[]; index: number }>): PackedEmbeddings | null {
  const dimensions = rows[0]?.embedding.length ?? 0;
  if (dimensions === 0 || rows.length * dimensions > PACKED_NUMBERS_MOST) return null;
  const ordered = [...rows].sort((a, b) => a.index - b.index);
  if (ordered.some((row, at) => row.index !== at || row.embedding.length !== dimensions)) return null;
  const bytes = new Uint8Array(ordered.length * dimensions * FLOAT_BYTES);
  const view = new DataView(bytes.buffer);
  ordered.forEach((row, at) => {
    for (let n = 0; n < dimensions; n++) view.setFloat32((at * dimensions + n) * FLOAT_BYTES, row.embedding[n]!, true);
  });
  return { dimensions, count: ordered.length, floats: toBase64(bytes) };
}

export function unpackEmbeddings(value: unknown): number[][] | null {
  if (!value || typeof value !== "object") return null;
  const { dimensions, count, floats } = value as Partial<PackedEmbeddings>;
  if (!Number.isInteger(dimensions) || !Number.isInteger(count) || typeof floats !== "string") return null;
  if (dimensions! < 1 || count! < 1 || dimensions! * count! > PACKED_NUMBERS_MOST) return null;
  const bytes = fromBase64(floats);
  if (!bytes || bytes.length !== dimensions! * count! * FLOAT_BYTES) return null;
  const view = new DataView(bytes.buffer);
  return Array.from({ length: count! }, (_, at) =>
    Array.from({ length: dimensions! }, (_, n) => Number(view.getFloat32((at * dimensions! + n) * FLOAT_BYTES, true).toPrecision(FLOAT_DIGITS))),
  );
}
