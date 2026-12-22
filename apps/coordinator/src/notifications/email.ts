export function parseMailbox(raw: string): string | { name: string; email: string } {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(raw);
  if (!m) return raw.trim();
  const name = m[1]?.replace(/^"|"$/g, "").trim() ?? "";
  return name ? { name, email: m[2]! } : m[2]!;
}
