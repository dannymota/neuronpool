import type { Bindings } from "./types";

export type StoredObject = { body: ReadableStream<Uint8Array>; type: string };
export type ByteSpan = { start: number; length: number };
export type FilePartRef = { partNumber: number; etag: string };

export type FileStore = {
  put(key: string, body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array, opts: { type: string; sha256?: string }): Promise<boolean>;
  get(key: string, span?: ByteSpan): Promise<StoredObject | null>;
  size(key: string): Promise<number | null>;
  remove(keys: string[]): Promise<void>;
  removeAll(prefix: string, keep?: ReadonlySet<string>): Promise<void>;
  removeOlder(prefix: string, before: number, after?: string): Promise<{ removed: number; reached: string | null }>;
  keepNewest(prefix: string, most: number): Promise<void>;
  used(prefix: string): Promise<number>;
  begin(key: string, type: string): Promise<string>;
  part(key: string, upload: string, number: number, body: ReadableStream<Uint8Array> | Uint8Array): Promise<FilePartRef>;
  finish(key: string, upload: string, parts: FilePartRef[]): Promise<number>;
};

const MOST_WITHOUT_LENGTH = 8 * 1024 * 1024;

export async function incomingFile(request: Request, most: number): Promise<ReadableStream<Uint8Array> | Uint8Array | null> {
  if (!request.body) return null;
  const said = request.headers.get("Content-Length");
  if (said !== null) return /^\d+$/.test(said) && Number(said) > 0 && Number(said) <= most ? request.body : null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > Math.min(most, MOST_WITHOUT_LENGTH)) return null;
    chunks.push(chunk);
  }
  return size > 0 ? new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer()) : null;
}

const LIST_LIMIT = 1000;
const LIST_PAGES = 50;

export function r2Files(bucket: R2Bucket): FileStore {
  const removeAll = async (prefix: string, keep?: ReadonlySet<string>) => {
    let cursor: string | undefined;
    for (;;) {
      const page = await bucket.list({ prefix, limit: LIST_LIMIT, cursor });
      const unwanted = page.objects.map((item) => item.key).filter((key) => !keep?.has(key));
      if (unwanted.length > 0) await bucket.delete(unwanted);
      if (!page.truncated) return;
      cursor = page.cursor;
    }
  };
  return {
    async put(key, body, opts) {
      try {
        return (await bucket.put(key, body, { httpMetadata: { contentType: opts.type }, ...(opts.sha256 ? { sha256: opts.sha256 } : {}) })) !== null;
      } catch (error) {
        if (opts.sha256 && /checksum|sha-?256|hash/i.test(String(error))) return false;
        throw error;
      }
    },
    async get(key, span) {
      const found = await bucket.get(key, span ? { range: { offset: span.start, length: span.length } } : undefined);
      if (!found || !("body" in found) || !found.body) return null;
      return { body: found.body, type: found.httpMetadata?.contentType ?? "application/octet-stream" };
    },
    size: async (key) => (await bucket.head(key))?.size ?? null,
    async remove(keys) {
      for (let at = 0; at < keys.length; at += LIST_LIMIT) await bucket.delete(keys.slice(at, at + LIST_LIMIT));
    },
    removeAll,
    async removeOlder(prefix, before, after) {
      let removed = 0;
      let cursor: string | undefined;
      let reached: string | null = null;
      for (let page = 0; page < LIST_PAGES; page += 1) {
        const found = await bucket.list({ prefix, limit: LIST_LIMIT, ...(cursor ? { cursor } : after ? { startAfter: after } : {}) });
        const old = found.objects.filter((item) => item.uploaded.getTime() < before).map((item) => item.key);
        if (old.length > 0) await bucket.delete(old);
        removed += old.length;
        reached = found.truncated ? (found.objects.at(-1)?.key ?? reached) : null;
        if (!found.truncated) break;
        cursor = found.cursor;
      }
      return { removed, reached };
    },
    async keepNewest(prefix, most) {
      const found = await bucket.list({ prefix, limit: LIST_LIMIT });
      const old = found.objects.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime()).slice(most);
      if (old.length > 0) await bucket.delete(old.map((item) => item.key));
    },
    async used(prefix) {
      let bytes = 0;
      let cursor: string | undefined;
      for (let page = 0; page < LIST_PAGES; page += 1) {
        const found = await bucket.list({ prefix, limit: LIST_LIMIT, cursor });
        bytes += found.objects.reduce((sum, item) => sum + item.size, 0);
        if (!found.truncated) break;
        cursor = found.cursor;
      }
      return bytes;
    },
    begin: async (key, type) => (await bucket.createMultipartUpload(key, { httpMetadata: { contentType: type } })).uploadId,
    part: (key, upload, number, body) => bucket.resumeMultipartUpload(key, upload).uploadPart(number, body),
    finish: async (key, upload, parts) => (await bucket.resumeMultipartUpload(key, upload).complete(parts)).size,
  };
}

type SweepMarks = { get(key: string): Promise<string | null>; put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>; delete(key: string): Promise<void> };

const SWEEP_MARK_KEPT_SEC = 86_400;

export async function sweepOlder(files: FileStore, marks: SweepMarks | null | undefined, prefix: string, before: number): Promise<number> {
  const mark = `files:sweep:${prefix}`;
  const after = (await marks?.get(mark)) ?? undefined;
  const { removed, reached } = await files.removeOlder(prefix, before, after);
  if (reached) await marks?.put(mark, reached, { expirationTtl: SWEEP_MARK_KEPT_SEC });
  else if (after) await marks?.delete(mark);
  return removed;
}

async function bytesOf(body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  return body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
}

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export function memoryFiles(clock: () => number = Date.now): FileStore & { keys(): string[] } {
  const held = new Map<string, { bytes: Uint8Array; type: string; at: number }>();
  const uploads = new Map<string, { type: string; parts: Map<number, Uint8Array> }>();
  let count = 0;
  return {
    keys: () => [...held.keys()],
    async put(key, body, opts) {
      const bytes = await bytesOf(body);
      if (opts.sha256 && (await sha256Bytes(bytes)) !== opts.sha256) return false;
      held.set(key, { bytes, type: opts.type, at: clock() });
      return true;
    },
    async get(key, span) {
      const found = held.get(key);
      if (!found) return null;
      const bytes = new Uint8Array(span ? found.bytes.subarray(span.start, span.start + span.length) : found.bytes);
      return { body: new Response(bytes).body!, type: found.type };
    },
    size: async (key) => held.get(key)?.bytes.byteLength ?? null,
    async remove(keys) {
      for (const key of keys) held.delete(key);
    },
    async removeAll(prefix, keep) {
      for (const key of [...held.keys()]) if (key.startsWith(prefix) && !keep?.has(key)) held.delete(key);
    },
    async removeOlder(prefix, before) {
      const old = [...held].filter(([key, item]) => key.startsWith(prefix) && item.at < before);
      for (const [key] of old) held.delete(key);
      return { removed: old.length, reached: null };
    },
    async keepNewest(prefix, most) {
      const old = [...held].reverse().filter(([key]) => key.startsWith(prefix)).sort((a, b) => b[1].at - a[1].at).slice(most);
      for (const [key] of old) held.delete(key);
    },
    used: async (prefix) => [...held].reduce((sum, [key, item]) => (key.startsWith(prefix) ? sum + item.bytes.byteLength : sum), 0),
    async begin(_key, type) {
      count += 1;
      uploads.set(String(count), { type, parts: new Map() });
      return String(count);
    },
    async part(_key, upload, number, body) {
      uploads.get(upload)!.parts.set(number, await bytesOf(body));
      return { partNumber: number, etag: String(number) };
    },
    async finish(key, upload, parts) {
      const { type, parts: sent } = uploads.get(upload)!;
      const bytes = new Uint8Array(await new Blob(parts.map((part) => new Uint8Array(sent.get(part.partNumber)!))).arrayBuffer());
      held.set(key, { bytes, type, at: clock() });
      uploads.delete(upload);
      return bytes.byteLength;
    },
  };
}

const shared = memoryFiles();

export function filesFor(deps: { files?: FileStore }, env: Pick<Bindings, "FILES"> | undefined): FileStore {
  return deps.files ?? (env?.FILES ? r2Files(env.FILES) : shared);
}

export function wantedSpan(header: string | undefined, whole: number): ByteSpan | "all" | "none" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return "all";
  const start = match[1] ? Number(match[1]) : Math.max(0, whole - Number(match[2]));
  const last = match[1] && match[2] ? Math.min(Number(match[2]), whole - 1) : whole - 1;
  return start < whole && last >= start ? { start, length: last - start + 1 } : "none";
}

export async function sendFile(files: FileStore, key: string, range: string | undefined, headers: Record<string, string> = {}): Promise<Response | null> {
  const whole = await files.size(key);
  if (whole === null) return null;
  const span = wantedSpan(range, whole);
  if (span === "none") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${whole}` } });
  const found = await files.get(key, span === "all" ? undefined : span);
  if (!found) return null;
  return new Response(found.body, {
    status: span === "all" ? 200 : 206,
    headers: {
      "Content-Type": found.type,
      "Content-Length": String(span === "all" ? whole : span.length),
      "Accept-Ranges": "bytes",
      ...(span === "all" ? {} : { "Content-Range": `bytes ${span.start}-${span.start + span.length - 1}/${whole}` }),
      ...headers,
    },
  });
}

export async function readFile(files: FileStore, key: string): Promise<Uint8Array | null> {
  const found = await files.get(key);
  return found ? new Uint8Array(await new Response(found.body).arrayBuffer()) : null;
}
