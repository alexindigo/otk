// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  calendarDayDistance,
  clockRangeTextWith,
  clockTextWith,
  isKnownClockInstant,
  localDayStart,
} from "../components/clock-day.ts";

function timeText(at: number): string {
  const date = new Date(at);
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function dateText(at: number, includeYear: boolean): string {
  const date = new Date(at);
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return includeYear ? `${day}/${date.getFullYear()}` : day;
}

function clockText(at: number, relativeTo?: number): string {
  return clockTextWith(at, relativeTo, timeText, dateText);
}

function clockRangeText(
  first: number,
  last?: number,
  relativeTo?: number,
): string {
  return clockRangeTextWith(first, last, relativeTo, " - ", timeText, dateText);
}

Deno.test("clock instants reject the unknown epoch sentinel and invalid times", () => {
  for (const at of [undefined, 0, -1, NaN, Infinity, -Infinity]) {
    assertEquals(isKnownClockInstant(at), false);
  }
  assertEquals(isKnownClockInstant(Date.UTC(2026, 11, 21)), true);
  const at = new Date(2026, 11, 21, 10, 30).getTime();
  assertEquals(clockText(0, at), "");
  assertEquals(clockRangeText(0, 0, at), "");
  assertEquals(clockRangeText(0, at, at), "10:30");
  assertEquals(clockRangeText(at, 0, at), "10:30");
});

Deno.test("localDayStart returns the instant at local midnight", () => {
  const midnight = new Date(2026, 0, 10).getTime();
  assertEquals(
    localDayStart(new Date(2026, 0, 10, 16, 25).getTime()),
    midnight,
  );
  assertEquals(localDayStart(midnight), midnight);
});

Deno.test("calendarDayDistance counts local dates in both directions", () => {
  const before = new Date(2025, 11, 31, 23, 59).getTime();
  const after = new Date(2026, 0, 1, 0, 1).getTime();
  assertEquals(calendarDayDistance(before, after), 1);
  assertEquals(calendarDayDistance(after, before), -1);
  assertEquals(
    calendarDayDistance(after, new Date(2026, 0, 1, 23, 59).getTime()),
    0,
  );
});

Deno.test("calendarDayDistance counts spring and fall DST days as one day", () => {
  const springStart = new Date(2026, 2, 8).getTime();
  const springEnd = new Date(2026, 2, 9).getTime();
  const fallStart = new Date(2026, 10, 1).getTime();
  const fallEnd = new Date(2026, 10, 2).getTime();
  if (Deno.env.get("TZ") === "America/Los_Angeles") {
    const hourMs = 3_600_000;
    assertEquals(springEnd - springStart, 23 * hourMs);
    assertEquals(fallEnd - fallStart, 25 * hourMs);
  }
  assertEquals(calendarDayDistance(springStart, springEnd), 1);
  assertEquals(calendarDayDistance(fallStart, fallEnd), 1);
});

Deno.test("clockText uses bare time today or ahead of the anchor", () => {
  const at = new Date(2026, 0, 10, 16, 25).getTime();
  const yesterday = new Date(2026, 0, 9, 23, 59).getTime();
  const today = new Date(2026, 0, 10).getTime();
  assertEquals(clockText(at), "16:25");
  assertEquals(clockText(at, today), "16:25");
  assertEquals(clockText(at, yesterday), "16:25");
});

Deno.test("clockText uses relative days through day six and dates thereafter", () => {
  const today = new Date(2026, 0, 10).getTime();
  for (const days of [1, 2, 3, 6]) {
    const at = new Date(2026, 0, 10 - days, 16, 25).getTime();
    assertEquals(
      clockText(at, today),
      `${days} ${days === 1 ? "day" : "days"} ago 16:25`,
    );
  }
  const weekAgo = new Date(2026, 0, 3, 16, 25).getTime();
  const lastYear = new Date(2025, 11, 10, 16, 25).getTime();
  assertEquals(clockText(weekAgo, today), "1/3 16:25");
  assertEquals(clockText(lastYear, today), "12/10/2025 16:25");
});

Deno.test("clockRangeText names a same-day range once and collapses equal labels", () => {
  const today = new Date(2026, 0, 10).getTime();
  const first = new Date(2026, 0, 7, 16, 25).getTime();
  const last = new Date(2026, 0, 7, 16, 40).getTime();
  const start = "3 days ago 16:25";
  assertEquals(clockRangeText(first, undefined, today), start);
  assertEquals(clockRangeText(first, first, today), start);
  assertEquals(clockRangeText(first, first + 1000, today), start);
  assertEquals(clockRangeText(first, last, today), `${start} - 16:40`);
});

Deno.test("clockRangeText labels both dates when the range crosses midnight", () => {
  const today = new Date(2026, 0, 10).getTime();
  const first = new Date(2025, 11, 10, 23, 55).getTime();
  const last = new Date(2025, 11, 11, 0, 5).getTime();
  assertEquals(
    clockRangeText(first, last, today),
    "12/10/2025 23:55 - 12/11/2025 0:05",
  );
  assertEquals(clockRangeText(first, last), "23:55 - 0:05");
});
