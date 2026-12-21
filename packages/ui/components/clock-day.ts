// SPDX-License-Identifier: LGPL-3.0-only
export function isKnownClockInstant(at: number | undefined): at is number {
  return typeof at === "number" && Number.isFinite(at) && at > 0;
}

export function localDayStart(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
    .getTime();
}

/** Compare local calendar dates without counting hours lost or gained to DST. */
export function calendarDayDistance(at: number, relativeTo: number): number {
  const first = new Date(at);
  const reference = new Date(relativeTo);
  const firstDay = Date.UTC(
    first.getFullYear(),
    first.getMonth(),
    first.getDate(),
  );
  const referenceDay = Date.UTC(
    reference.getFullYear(),
    reference.getMonth(),
    reference.getDate(),
  );
  return Math.round((referenceDay - firstDay) / 86_400_000);
}

export function clockTextWith(
  at: number,
  relativeTo: number | undefined,
  formatTime: (at: number) => string,
  formatDate: (at: number, includeYear: boolean) => string,
): string {
  if (!isKnownClockInstant(at)) return "";
  const time = formatTime(at);
  if (relativeTo === undefined) return time;
  const days = calendarDayDistance(at, relativeTo);
  if (days <= 0) return time;
  if (days === 1) return `1 day ago ${time}`;
  if (days >= 2 && days <= 6) return `${days} days ago ${time}`;

  const date = new Date(at);
  const reference = new Date(relativeTo);
  return `${
    formatDate(at, date.getFullYear() !== reference.getFullYear())
  } ${time}`;
}

export function clockRangeTextWith(
  first: number,
  last: number | undefined,
  relativeTo: number | undefined,
  separator: string,
  formatTime: (at: number) => string,
  formatDate: (at: number, includeYear: boolean) => string,
): string {
  if (!isKnownClockInstant(first)) {
    return isKnownClockInstant(last)
      ? clockTextWith(last, relativeTo, formatTime, formatDate)
      : "";
  }
  const start = clockTextWith(first, relativeTo, formatTime, formatDate);
  if (!isKnownClockInstant(last) || last === first) return start;
  if (relativeTo === undefined || calendarDayDistance(first, last) === 0) {
    const end = formatTime(last);
    return start === end || formatTime(first) === end
      ? start
      : `${start}${separator}${end}`;
  }
  const end = clockTextWith(last, relativeTo, formatTime, formatDate);
  return `${start}${separator}${end}`;
}
