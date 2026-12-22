import type { Host } from "../types";

export function computerName(host: Pick<Host, "hostname" | "called">): string {
  return host.called || host.hostname;
}
