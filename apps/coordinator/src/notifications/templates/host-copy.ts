export function hostNotifyCopy(hostname: string | null | undefined, hostId: string): string {
  const name = typeof hostname === "string" ? hostname.trim() : "";
  return name || hostId;
}
