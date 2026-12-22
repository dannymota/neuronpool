import type { EdrHttpClient, EdrHttpRequest, EdrHttpResponse } from "./types";

export function defaultEdrHttpClient(fetchImpl: typeof fetch = fetch, timeoutMs = 8_000): EdrHttpClient {
  return async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    const res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: unknown = null;
    try {
      const text = await res.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, ok: res.ok, body };
  };
}
