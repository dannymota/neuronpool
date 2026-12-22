import { describe, expect, it } from "vitest";
import {
  isInWindow,
  nextTransition,
  parseWindow,
  tryParseWindow,
} from "./schedule";

const TZ = "UTC";
const NY = "America/New_York";

function at(iso: string): Date {
  return new Date(iso);
}

describe("parseWindow", () => {
  it("parses day ranges and overnight HH:MM-HH:MM", () => {
    const w = parseWindow("mon-fri 22:00-08:00");
    expect([...w.days].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(w.startMinutes).toBe(22 * 60);
    expect(w.endMinutes).toBe(8 * 60);
    expect(w.overnight).toBe(true);
    expect(w.spec).toBe("mon-fri 22:00-08:00");
  });

  it("parses comma lists and 00:00-24:00 all-day", () => {
    const w = parseWindow("sat,sun 00:00-24:00");
    expect([...w.days].sort()).toEqual([0, 6]);
    expect(w.startMinutes).toBe(0);
    expect(w.endMinutes).toBe(24 * 60);
    expect(w.overnight).toBe(false);
  });

  it("parses a single day and a same-day window", () => {
    const w = parseWindow("Wed 09:00-17:00");
    expect([...w.days]).toEqual([3]);
    expect(w.startMinutes).toBe(9 * 60);
    expect(w.endMinutes).toBe(17 * 60);
    expect(w.overnight).toBe(false);
  });

  it("rejects invalid specs without throwing from tryParseWindow", () => {
    expect(() => parseWindow("whenever")).toThrow(/sharing hours/);
    expect(() => parseWindow("mon-fri 25:00-08:00")).toThrow(/sharing hours/);
    expect(() => parseWindow("mon-fri 22:00-08:60")).toThrow(/sharing hours/);
    expect(() => parseWindow("xyz 22:00-08:00")).toThrow(/sharing hours/);
    expect(tryParseWindow("not a window")).toBeNull();
    expect(tryParseWindow("mon-fri 22:00-08:00")?.overnight).toBe(true);
  });
});

describe("isInWindow (overnight wrap)", () => {
  const windows = ["mon-fri 22:00-08:00"];

  it.each([
    ["2026-01-12T21:59:00.000Z", false, "Monday 21:59 — before start"],
    ["2026-01-12T22:00:00.000Z", true, "Monday 22:00 — start"],
    ["2026-01-12T23:30:00.000Z", true, "Monday 23:30"],
    ["2026-01-13T00:00:00.000Z", true, "Tuesday 00:00 — wrap from Monday"],
    ["2026-01-13T07:59:00.000Z", true, "Tuesday 07:59 — still wrapping"],
    ["2026-01-13T08:00:00.000Z", false, "Tuesday 08:00 — end"],
    ["2026-01-13T12:00:00.000Z", false, "Tuesday midday"],
    ["2026-01-16T22:00:00.000Z", true, "Friday 22:00"],
    ["2026-01-17T07:00:00.000Z", true, "Saturday 07:00 — Friday wrap"],
    ["2026-01-17T08:00:00.000Z", false, "Saturday 08:00 — Friday wrap ended"],
    ["2026-01-17T22:00:00.000Z", false, "Saturday 22:00 — sat not listed"],
    ["2026-01-11T23:00:00.000Z", false, "Sunday 23:00"],
    ["2026-01-12T07:00:00.000Z", false, "Monday 07:00 — no Sunday start"],
  ] as const)("%s in=%s (%s)", (iso, expected, _label) => {
    expect(isInWindow(at(iso), windows, TZ)).toBe(expected);
  });
});

describe("isInWindow (Sunday→Monday wrap)", () => {
  const windows = ["sun 22:00-08:00"];

  it("is inside on Sunday night and Monday morning, outside otherwise", () => {
    expect(isInWindow(at("2026-01-11T22:00:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-11T23:59:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-12T00:00:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-12T07:59:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-12T08:00:00.000Z"), windows, TZ)).toBe(false);
    expect(isInWindow(at("2026-01-10T23:00:00.000Z"), windows, TZ)).toBe(false);
    expect(isInWindow(at("2026-01-12T22:00:00.000Z"), windows, TZ)).toBe(false);
  });
});

describe("isInWindow (all-day + empty)", () => {
  it("covers sat,sun 00:00-24:00", () => {
    const windows = ["sat,sun 00:00-24:00"];
    expect(isInWindow(at("2026-01-17T00:00:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-17T12:00:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-17T23:59:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-18T00:00:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-18T23:59:00.000Z"), windows, TZ)).toBe(true);
    expect(isInWindow(at("2026-01-16T12:00:00.000Z"), windows, TZ)).toBe(false);
    expect(isInWindow(at("2026-01-19T12:00:00.000Z"), windows, TZ)).toBe(false);
  });

  it("treats empty windows as always in (no schedule restriction)", () => {
    expect(isInWindow(at("2026-01-12T12:00:00.000Z"), [], TZ)).toBe(true);
  });

  it("ignores invalid entries rather than throwing", () => {
    expect(isInWindow(at("2026-01-12T23:00:00.000Z"), ["nope", "mon-fri 22:00-08:00"], TZ)).toBe(true);
  });
});

describe("isInWindow (DST)", () => {
  const windows = ["mon-fri 09:00-17:00"];

  it("uses the timezone offset in force on that calendar day", () => {
    expect(isInWindow(at("2026-01-12T13:59:00.000Z"), windows, NY)).toBe(false);
    expect(isInWindow(at("2026-01-12T14:00:00.000Z"), windows, NY)).toBe(true);
    expect(isInWindow(at("2026-01-12T21:59:00.000Z"), windows, NY)).toBe(true);
    expect(isInWindow(at("2026-01-12T22:00:00.000Z"), windows, NY)).toBe(false);

    expect(isInWindow(at("2026-07-13T12:59:00.000Z"), windows, NY)).toBe(false);
    expect(isInWindow(at("2026-07-13T13:00:00.000Z"), windows, NY)).toBe(true);
    expect(isInWindow(at("2026-07-13T20:59:00.000Z"), windows, NY)).toBe(true);
    expect(isInWindow(at("2026-07-13T21:00:00.000Z"), windows, NY)).toBe(false);
  });

  it("stays in an all-day Sunday window across the spring-forward gap", () => {
    const sun = ["sun 00:00-24:00"];
    expect(isInWindow(at("2026-03-08T05:00:00.000Z"), sun, NY)).toBe(true);
    expect(isInWindow(at("2026-03-08T07:00:00.000Z"), sun, NY)).toBe(true);
    expect(isInWindow(at("2026-03-08T16:00:00.000Z"), sun, NY)).toBe(true);
    expect(isInWindow(at("2026-03-09T04:00:00.000Z"), sun, NY)).toBe(false);
  });
});

describe("nextTransition", () => {
  const windows = ["mon-fri 22:00-08:00"];

  it("returns the next enter at 22:00 when currently outside", () => {
    const next = nextTransition(at("2026-01-12T21:00:00.000Z"), windows, TZ);
    expect(next?.toISOString()).toBe("2026-01-12T22:00:00.000Z");
  });

  it("returns the next exit at 08:00 when currently inside an overnight wrap", () => {
    const next = nextTransition(at("2026-01-12T23:00:00.000Z"), windows, TZ);
    expect(next?.toISOString()).toBe("2026-01-13T08:00:00.000Z");
  });

  it("returns the Sunday→Monday wrap enter", () => {
    const next = nextTransition(at("2026-01-11T12:00:00.000Z"), ["sun 22:00-08:00"], TZ);
    expect(next?.toISOString()).toBe("2026-01-11T22:00:00.000Z");
  });

  it("returns null when windows are empty or cover every instant", () => {
    expect(nextTransition(at("2026-01-12T12:00:00.000Z"), [], TZ)).toBeNull();
    expect(
      nextTransition(at("2026-01-12T12:00:00.000Z"), ["mon-sun 00:00-24:00"], TZ),
    ).toBeNull();
  });
});
