import { AsyncLocalStorage } from "node:async_hooks";

const reading = new AsyncLocalStorage<string>();
const formats = new Map<string, { day: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();

function formatsIn(zone: string) {
  const known = formats.get(zone);
  if (known) return known;
  const made = {
    day: new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric", year: "numeric" }),
    time: new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
  };
  formats.set(zone, made);
  return made;
}

function known(zone: string | undefined): zone is string {
  if (!zone) return false;
  try {
    formatsIn(zone);
    return true;
  } catch {
    return false;
  }
}

export function inZoneOf<T>(request: Request, serverZone: string | undefined, work: () => T): T {
  const readers = (request as Request & { cf?: { timezone?: string } }).cf?.timezone;
  return reading.run([readers, serverZone].find(known) ?? "UTC", work);
}

const here = () => formatsIn(reading.getStore() ?? "UTC");

export function offsetNow(at: number): number {
  const zone = reading.getStore() ?? "UTC";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(at).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(at / 1000) * 1000;
}

export const dayCopy = (at: number): string => here().day.format(at);

export const timeCopy = (at: number): string => `${here().day.format(at)}, ${here().time.format(at).replace(/\u202f/g, " ")}`;
