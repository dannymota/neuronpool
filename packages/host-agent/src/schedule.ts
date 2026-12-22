export const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export type ParsedWindow = {
  spec: string;
  days: Set<number>;
  startMinutes: number;
  endMinutes: number;
  overnight: boolean;
};

const FULL_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const DAY_INDEX: Record<string, number> = {
  ...Object.fromEntries(DAY_NAMES.map((name, at) => [name, at])),
  ...Object.fromEntries(FULL_NAMES.map((name, at) => [name, at])),
  tues: 2,
  thur: 4,
  thurs: 4,
};
const DAY_GROUPS: Record<string, string> = { "": "sun-sat", daily: "sun-sat", "every day": "sun-sat", everyday: "sun-sat", weekdays: "mon-fri", weekday: "mon-fri", weekends: "sat,sun", weekend: "sat,sun" };
export const HOURS_EXAMPLE = 'Write them like "mon-fri 22:00-08:00" or "daily 10pm-8am".';

export class ScheduleParseError extends Error {
  constructor(spec: string) {
    super(`"${spec}" can't be read as sharing hours. ${HOURS_EXAMPLE}`);
    this.name = "ScheduleParseError";
  }
}

function dayIndex(token: string): number {
  const at = DAY_INDEX[token];
  if (at === undefined) throw new Error("unknown day");
  return at;
}

function parseDays(spec: string): Set<number> {
  const words = spec.trim().toLowerCase().replace(/[\u2013\u2014]/g, "-").replace(/\s+(?:to|through)\s+/g, "-").replace(/\s*-\s*/g, "-").replace(/[\s:,]+$/, "");
  const days = new Set<number>();
  for (const token of (DAY_GROUPS[words] ?? words).split(/\s*,\s*and\s+|\s+and\s+|[\s,]+/)) {
    const ends = token.split("-");
    if (ends.length > 2) throw new Error("unknown days");
    const last = dayIndex(ends.at(-1)!);
    let day = dayIndex(ends[0]!);
    days.add(day);
    while (day !== last) {
      day = (day + 1) % 7;
      days.add(day);
    }
  }
  return days;
}

const TIME = "(\\d{1,2})(?::(\\d{2}))?\\s*([ap]m)?";
const HOURS = new RegExp(`^(.*?)\\s*${TIME}\\s*(?:-|\u2013|\u2014|to|until)\\s*${TIME}$`, "i");

function minutesOf(hour: string, minute: string | undefined, half: string | undefined, role: "start" | "end"): number {
  const h = Number(hour);
  const m = Number(minute ?? 0);
  if ((minute === undefined && half === undefined) || m > 59) throw new Error("unclear time");
  if (half) {
    if (h < 1 || h > 12) throw new Error("unclear time");
    return ((h % 12) + (half.toLowerCase() === "pm" ? 12 : 0)) * 60 + m;
  }
  if (role === "end" && h === 24 && m === 0) return 24 * 60;
  if (h > 23) throw new Error("unclear time");
  return h * 60 + m;
}

export function parseWindow(spec: string): ParsedWindow {
  const trimmed = spec.trim();
  const match = HOURS.exec(trimmed);
  if (!match) throw new ScheduleParseError(trimmed);
  try {
    const days = parseDays(match[1]!);
    const startMinutes = minutesOf(match[2]!, match[3], match[4], "start");
    const endMinutes = minutesOf(match[5]!, match[6], match[7], "end");
    if (startMinutes === endMinutes) throw new Error("no length");
    return { spec: trimmed, days, startMinutes, endMinutes, overnight: startMinutes > endMinutes };
  } catch {
    throw new ScheduleParseError(trimmed);
  }
}

export function tryParseWindow(spec: string): ParsedWindow | null {
  try {
    return parseWindow(spec);
  } catch {
    return null;
  }
}

export function parseWindows(specs: string[]): ParsedWindow[] {
  return specs.map(tryParseWindow).filter((parsed) => parsed !== null);
}

export function unreadableWindows(specs: string[]): string[] {
  return specs.filter((spec) => tryParseWindow(spec) === null);
}

export function dayAndTime(at: Date, now: Date): string {
  const day = at.toDateString() === now.toDateString() ? "" : `${at.toLocaleDateString("en-US", { weekday: "long" })} at `;
  return `${day}${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

type LocalParts = { weekday: number; minutes: number };

function localParts(now: Date, tz?: string): LocalParts {
  if (!tz) {
    return { weekday: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
  }
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(now)) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  const weekdayName = (bag.weekday ?? "").slice(0, 3).toLowerCase();
  const weekday = DAY_INDEX[weekdayName];
  let hour = Number(bag.hour);
  const minute = Number(bag.minute);
  if (hour === 24) hour = 0;
  if (weekday === undefined || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    return { weekday: now.getUTCDay(), minutes: now.getUTCHours() * 60 + now.getUTCMinutes() };
  }
  return { weekday, minutes: hour * 60 + minute };
}

function yesterday(weekday: number): number {
  return (weekday + 6) % 7;
}

function windowContains(parts: LocalParts, window: ParsedWindow): boolean {
  const { weekday, minutes } = parts;
  if (!window.overnight) {
    return window.days.has(weekday) && minutes >= window.startMinutes && minutes < window.endMinutes;
  }
  if (window.days.has(weekday) && minutes >= window.startMinutes) return true;
  if (window.days.has(yesterday(weekday)) && minutes < window.endMinutes) return true;
  return false;
}

export function isInWindow(now: Date, windows: string[], tz?: string): boolean {
  if (windows.length === 0) return true;
  const parsed = parseWindows(windows);
  const parts = localParts(now, tz);
  return parsed.some((w) => windowContains(parts, w));
}

const MINUTE_MS = 60_000;
const WEEK_MS = 8 * 24 * 60 * MINUTE_MS;

function weekAlwaysCovered(parsed: ParsedWindow[]): boolean {
  for (let weekday = 0; weekday < 7; weekday++) {
    for (let minutes = 0; minutes < 24 * 60; minutes++) {
      if (!parsed.some((w) => windowContains({ weekday, minutes }, w))) return false;
    }
  }
  return true;
}

export function nextTransition(now: Date, windows: string[], tz?: string): Date | null {
  const parsed = parseWindows(windows);
  if (parsed.length === 0) return null;
  if (weekAlwaysCovered(parsed)) return null;
  const inNow = parsed.some((w) => windowContains(localParts(now, tz), w));
  const start = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = start + WEEK_MS;
  for (let t = start; t < limit; t += MINUTE_MS) {
    const at = new Date(t);
    const parts = localParts(at, tz);
    const inside = parsed.some((w) => windowContains(parts, w));
    if (inside !== inNow) return at;
  }
  return null;
}
