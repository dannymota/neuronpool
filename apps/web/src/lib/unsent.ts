const STORE = "np.unsent";
const KEPT_MS = 60 * 60 * 1000;
const SECRET = /secret|token|password|key/i;

type Unsent = { account: string; path: string; action: string; at: number; signedOut: boolean; fields: [string, string][] };
type Typed = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

function read(): Unsent | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(STORE) ?? "null") as Unsent | null;
    return kept && Date.now() - kept.at < KEPT_MS ? kept : null;
  } catch {
    return null;
  }
}

function write(kept: Unsent | null): void {
  try {
    if (kept) sessionStorage.setItem(STORE, JSON.stringify(kept));
    else sessionStorage.removeItem(STORE);
  } catch {
    return;
  }
}

function typedIn(form: HTMLFormElement): Typed[] {
  return ([...form.elements] as unknown[]).filter((field): field is Typed => {
    if (field instanceof HTMLInputElement) return !["hidden", "password", "file", "submit", "button"].includes(field.type) && Boolean(field.name) && !SECRET.test(field.name);
    return (field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) && Boolean(field.name) && !SECRET.test(field.name);
  });
}

const ticks = (field: Typed): field is HTMLInputElement => field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio");

export function rememberSent(form: HTMLFormElement, account = ""): void {
  const fields = typedIn(form).flatMap((field): [string, string][] => (ticks(field) && !field.checked ? [] : [[field.name, field.value]]));
  write(fields.length > 0 ? { account, path: location.pathname, action: form.getAttribute("action") ?? "", at: Date.now(), signedOut: false, fields } : null);
}

export function keepUnsent(next: string | undefined): void {
  const kept = read();
  if (kept && next?.split("?")[0] === kept.path) write({ ...kept, signedOut: true });
}

export function restoreUnsent(form: HTMLFormElement, account = ""): boolean {
  const kept = read();
  if (!kept || kept.path !== location.pathname) return false;
  if (!kept.signedOut || kept.account !== account) {
    write(null);
    return false;
  }
  if (kept.action !== (form.getAttribute("action") ?? "")) return false;
  write(null);
  for (const field of typedIn(form)) {
    if (ticks(field)) {
      if (field.checked !== kept.fields.some(([name, value]) => name === field.name && value === field.value)) field.click();
      continue;
    }
    const value = kept.fields.find(([name]) => name === field.name)?.[1];
    if (value === undefined || value === field.value) continue;
    const kind = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : field instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  }
  return true;
}
