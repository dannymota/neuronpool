const MARK = "neuronpool-reopened";
const WAITS = [1_500, 4_000, 10_000];
const FORGET_AFTER = 60_000;

type Tries = { count: number; at: number };

function triesSoFar(): Tries {
  const [count, at] = (sessionStorage.getItem(MARK) ?? "").split(" ").map(Number);
  return count && at && Date.now() - at < FORGET_AFTER ? { count, at } : { count: 0, at: 0 };
}

const typed = (): boolean => [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input:not([type=hidden]),textarea")].some((field) => field.value !== field.defaultValue);

export function reopenSoon(): void {
  try {
    const { count } = triesSoFar();
    const wait = WAITS[count];
    if (wait === undefined) return;
    setTimeout(() => {
      if (typed()) return;
      sessionStorage.setItem(MARK, `${count + 1} ${Date.now()}`);
      if (location.hash) location.reload();
      else location.replace(location.href);
    }, wait);
  } catch {
    return;
  }
}
