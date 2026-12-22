import { LINK_RING } from "@neuronpool/shared";

export type RingAnswer = "heard" | "gone" | "unlinked";

export type Ring = (hostId: string) => Promise<RingAnswer>;

export const noRing: Ring = async () => "unlinked";

export function durableRing(links: DurableObjectNamespace | undefined): Ring {
  if (!links) return noRing;
  return async (hostId) => {
    try {
      const res = await links.get(links.idFromName(hostId)).fetch(`https://computer/${LINK_RING}`, { method: "POST" });
      return ((await res.json()) as { answer: RingAnswer }).answer;
    } catch {
      return "unlinked";
    }
  };
}

export function connectComputer(links: DurableObjectNamespace, hostId: string, request: Request): Promise<Response> {
  return links.get(links.idFromName(hostId)).fetch(new Request(`https://computer/link?host=${encodeURIComponent(hostId)}`, { headers: request.headers }));
}
