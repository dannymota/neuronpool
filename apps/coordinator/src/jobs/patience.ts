export const QUIET_MOST_MS = 50_000;
export const PAD_EVERY_MS = 15_000;

export type Patience = { quietMs?: number; everyMs?: number };

export async function patiently(answer: Promise<Response>, { quietMs = QUIET_MOST_MS, everyMs = PAD_EVERY_MS }: Patience = {}): Promise<Response> {
  let timer: ReturnType<typeof setTimeout>;
  const quiet = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), quietMs);
  });
  const early = await Promise.race([answer, quiet]).finally(() => clearTimeout(timer));
  if (early) return early;
  const encoder = new TextEncoder();
  let pad: ReturnType<typeof setInterval>;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const space = () => {
        try {
          controller.enqueue(encoder.encode("\n"));
        } catch {
          clearInterval(pad);
        }
      };
      pad = setInterval(space, everyMs);
      space();
      const text = await answer.then((res) => res.text()).catch(() => JSON.stringify({ error: { message: "The answer was not finished. Try again.", type: "server_error", code: "internal_error" } }));
      clearInterval(pad);
      try {
        controller.enqueue(encoder.encode(text));
        controller.close();
      } catch {
        return;
      }
    },
    cancel: () => clearInterval(pad),
  });
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
