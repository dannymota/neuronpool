export const XML_MAX_CHARS = 262_144;
export const XML_MAX_DEPTH = 64;
export const XML_MAX_NODES = 20_000;
const XML_NS = "http://www.w3.org/XML/1998/namespace";

export type XmlAttr = { name: string; prefix: string; local: string; ns: string; value: string };

export type XmlElement = {
  name: string;
  prefix: string;
  local: string;
  ns: string;
  attrs: XmlAttr[];
  scope: Map<string, string>;
  children: Array<XmlElement | string>;
  parent: XmlElement | null;
};

const NAME = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;
const SPACE = /[ \t\n]*/y;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function fail(): never {
  throw new Error("malformed");
}

function decode(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&([^;&<]*)(;?)/g, (_all, body: string, end: string) => {
    if (end !== ";") fail();
    if (body in NAMED) return NAMED[body]!;
    const code = /^#x[0-9a-fA-F]{1,6}$/.test(body) ? Number.parseInt(body.slice(2), 16) : /^#\d{1,7}$/.test(body) ? Number.parseInt(body.slice(1), 10) : -1;
    if (code <= 0 || code > 0x10ffff) fail();
    return String.fromCodePoint(code);
  });
}

function split(name: string): { prefix: string; local: string } {
  const colon = name.indexOf(":");
  return colon < 0 ? { prefix: "", local: name } : { prefix: name.slice(0, colon), local: name.slice(colon + 1) };
}

function match(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
}

function read(source: string): XmlElement {
  if (source.length > XML_MAX_CHARS) fail();
  const text = source.replace(/\r\n?/g, "\n");
  let at = 0;
  let nodes = 0;
  let depth = 0;
  let root: XmlElement | null = null;
  let open: XmlElement | null = null;

  const addText = (words: string) => {
    if (!open) {
      if (words.trim() !== "") fail();
      return;
    }
    const last = open.children.at(-1);
    if (typeof last === "string") open.children[open.children.length - 1] = last + words;
    else if (words !== "") open.children.push(words);
  };

  while (at < text.length) {
    if (text[at] !== "<") {
      const next = text.indexOf("<", at);
      const stop = next < 0 ? text.length : next;
      addText(decode(text.slice(at, stop)));
      at = stop;
      continue;
    }
    if (text.startsWith("<!--", at)) {
      const end = text.indexOf("-->", at + 4);
      if (end < 0) fail();
      at = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", at)) {
      const end = text.indexOf("]]>", at + 9);
      if (end < 0 || !open) fail();
      addText(text.slice(at + 9, end));
      at = end + 3;
      continue;
    }
    if (text.startsWith("<?", at)) {
      const end = text.indexOf("?>", at);
      if (end < 0 || at !== 0 || !text.startsWith("<?xml", at)) fail();
      at = end + 2;
      continue;
    }
    if (text[at + 1] === "!") fail();
    if (text[at + 1] === "/") {
      const end = text.indexOf(">", at);
      if (end < 0 || !open || text.slice(at + 2, end).trimEnd() !== open.name) fail();
      open = open!.parent;
      depth -= 1;
      at = end + 1;
      continue;
    }

    if (root && !open) fail();
    const name = match(NAME, text, at + 1);
    if (!name) fail();
    at += 1 + name!.length;
    const raw: Array<{ name: string; value: string }> = [];
    let selfClosing = false;
    for (;;) {
      const gap = match(SPACE, text, at) ?? "";
      at += gap.length;
      if (text[at] === ">") {
        at += 1;
        break;
      }
      if (text.startsWith("/>", at)) {
        at += 2;
        selfClosing = true;
        break;
      }
      const attr = match(NAME, text, at);
      if (!attr || gap === "") fail();
      at += attr!.length;
      at += (match(SPACE, text, at) ?? "").length;
      if (text[at] !== "=") fail();
      at += 1;
      at += (match(SPACE, text, at) ?? "").length;
      const quote = text[at];
      if (quote !== '"' && quote !== "'") fail();
      const end = text.indexOf(quote!, at + 1);
      if (end < 0) fail();
      const value = text.slice(at + 1, end);
      if (value.includes("<")) fail();
      raw.push({ name: attr!, value: decode(value.replace(/[\t\n]/g, " ")) });
      at = end + 1;
    }

    nodes += 1;
    depth += 1;
    if (nodes > XML_MAX_NODES || depth > XML_MAX_DEPTH) fail();
    const scope = new Map<string, string>(open ? open.scope : [["xml", XML_NS]]);
    for (const { name: attr, value } of raw) {
      if (attr === "xmlns") scope.set("", value);
      else if (attr.startsWith("xmlns:")) {
        if (value === "" || attr === "xmlns:xml" || attr === "xmlns:xmlns") fail();
        scope.set(attr.slice(6), value);
      }
    }
    const { prefix, local } = split(name!);
    if (prefix !== "" && !scope.has(prefix)) fail();
    const attrs: XmlAttr[] = [];
    for (const { name: attr, value } of raw) {
      if (attr === "xmlns" || attr.startsWith("xmlns:")) continue;
      const part = split(attr);
      if (part.prefix !== "" && !scope.has(part.prefix)) fail();
      const ns = part.prefix === "" ? "" : scope.get(part.prefix)!;
      if (attrs.some((seen) => seen.ns === ns && seen.local === part.local)) fail();
      attrs.push({ name: attr, prefix: part.prefix, local: part.local, ns, value });
    }
    const element: XmlElement = { name: name!, prefix, local, ns: scope.get(prefix) ?? "", attrs, scope, children: [], parent: open };
    if (open) open.children.push(element);
    else root = element;
    if (selfClosing) depth -= 1;
    else open = element;
  }
  if (open || !root) fail();
  return root!;
}

export function parseXml(source: string): XmlElement | null {
  try {
    return read(source);
  } catch {
    return null;
  }
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#xD;");
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;").replace(/\t/g, "&#x9;").replace(/\n/g, "&#xA;").replace(/\r/g, "&#xD;");
}

function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalXml(top: XmlElement, opts: { without?: XmlElement | null; inclusive?: string[] } = {}): string {
  const inclusive = (opts.inclusive ?? []).map((prefix) => (prefix === "#default" ? "" : prefix));
  const out: string[] = [];
  const walk = (el: XmlElement, rendered: Map<string, string>) => {
    const wanted = new Set<string>([el.prefix, ...inclusive]);
    for (const attr of el.attrs) if (attr.prefix !== "") wanted.add(attr.prefix);
    wanted.delete("xml");
    const declared: Array<[string, string]> = [];
    for (const prefix of wanted) {
      const uri = el.scope.get(prefix) ?? "";
      if (uri !== (rendered.get(prefix) ?? "")) declared.push([prefix, uri]);
    }
    declared.sort((a, b) => order(a[0], b[0]));
    const inside = declared.length > 0 ? new Map([...rendered, ...declared]) : rendered;
    out.push("<", el.name);
    for (const [prefix, uri] of declared) out.push(prefix === "" ? ' xmlns="' : ` xmlns:${prefix}="`, escapeAttr(uri), '"');
    for (const attr of [...el.attrs].sort((a, b) => order(a.ns, b.ns) || order(a.local, b.local))) out.push(" ", attr.name, '="', escapeAttr(attr.value), '"');
    out.push(">");
    for (const child of el.children) {
      if (typeof child === "string") out.push(escapeText(child));
      else if (child !== opts.without) walk(child, inside);
    }
    out.push("</", el.name, ">");
  };
  walk(top, new Map());
  return out.join("");
}

export function everyElement(root: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const el = pending.pop()!;
    found.push(el);
    for (let at = el.children.length - 1; at >= 0; at -= 1) {
      const child = el.children[at]!;
      if (typeof child !== "string") pending.push(child);
    }
  }
  return found;
}

export function childElements(el: XmlElement | null, ns: string, local: string): XmlElement[] {
  if (!el) return [];
  return el.children.filter((child): child is XmlElement => typeof child !== "string" && child.ns === ns && child.local === local);
}

export function onlyChild(el: XmlElement | null, ns: string, local: string): XmlElement | null {
  const found = childElements(el, ns, local);
  return found.length === 1 ? found[0]! : null;
}

export function textOf(el: XmlElement | null): string {
  if (!el) return "";
  return el.children.filter((child): child is string => typeof child === "string").join("");
}

export function attrOf(el: XmlElement | null, local: string): string | null {
  return el?.attrs.find((attr) => attr.ns === "" && attr.local === local)?.value ?? null;
}
