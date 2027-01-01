// SPDX-License-Identifier: LGPL-3.0-only
const exact = new Intl.NumberFormat("en-US");
/** Exact audit counts; compact labels remain the usage formatter's concern. */
export const exactCount = (value: number): string => exact.format(value);
/** A numeric reading and its total share one presentation separator. */
export function formatRatio(value: string, total: string): string {
  return `${value} / ${total}`;
}
/** Unknown attribution (including legacy empty models) has no model label. */
export function formatAssistantModelLabel(
  ref?: { provider?: string; model?: string },
): string | undefined {
  const model = ref?.model?.trim();
  if (!model) return;
  const provider = ref?.provider?.trim();
  return provider ? `${provider}/${model}` : model;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  const value = index && bytes < 10
    ? Math.round(bytes * 10) / 10
    : Math.round(bytes);
  return `${value} ${units[index]}`;
}
export type TimeUnit = "d" | "h" | "m" | "s";
export interface TimePart {
  readonly value: string;
  readonly unit: TimeUnit;
}
export interface TimeText {
  readonly parts: readonly TimePart[];
  readonly word?: "now";
  readonly text: string;
  readonly spoken: string;
  readonly iso: string;
}

export const META_SEPARATOR = " · ";
export function metaParts<T>(
  items: readonly (T | string | undefined | false)[],
): (T | string)[] {
  return items.filter((item): item is T | string =>
    item !== undefined && item !== false && item !== ""
  );
}
/** One plain-text metadata flow, shared by ChromeMeta and tool presentations. */
export const metaList = (
  items: readonly (TimeText | string | undefined | false)[],
): string =>
  metaParts(items).map((item) => typeof item === "string" ? item : item.text)
    .join(META_SEPARATOR);

const unitNames = { d: "day", h: "hour", m: "minute", s: "second" } as const;
const units = Object.fromEntries(
  Object.entries(unitNames).map(([key, unit]) => [
    key,
    new Intl.NumberFormat("en-US", {
      style: "unit",
      unit,
      unitDisplay: "long",
    }),
  ]),
) as Record<TimeUnit, Intl.NumberFormat>;
const list = new Intl.ListFormat("en-US", { style: "long", type: "unit" });

type AgeReference =
  | "now"
  | "inactive"
  | "attention"
  | "run"
  | "working"
  | "blocked"
  | "finished"
  | "dependencies"
  | "quiet";

/** Format accessible spoken text for an elapsed age and semantic reference. */
export function formatAgeSpoken(
  duration: string | undefined,
  reference: AgeReference,
): string {
  if (!duration) {
    if (reference === "run") return "Running, just started";
    if (reference === "working") return "Working, just started";
    if (reference === "blocked") return "Waiting for you, just started";
    if (reference === "finished") return "Finished just now";
    if (reference === "dependencies") return "Terminal running, just started";
    if (reference === "quiet") return "No activity, just now";
    return "just now";
  }
  if (reference === "run") return `Running for ${duration}`;
  if (reference === "working") return `Working for ${duration}`;
  if (reference === "blocked") return `Waiting for you for ${duration}`;
  if (reference === "finished") return `Finished ${duration} ago`;
  if (reference === "dependencies") return `Terminal running for ${duration}`;
  if (reference === "quiet") return `No activity for ${duration}`;
  if (reference === "inactive") return `${duration} before it became inactive`;
  return `${duration} ago`;
}

function build(
  parts: readonly TimePart[],
  age?: { at: number; reference: AgeReference },
): TimeText {
  if (age && !parts.length) {
    return {
      parts,
      word: "now",
      text: "now",
      spoken: formatAgeSpoken(undefined, age.reference),
      iso: new Date(age.at).toISOString(),
    };
  }
  const text = parts.map(({ value, unit }) => `${value}${unit}`).join(" ");
  const spoken = list.format(
    parts.map(({ value, unit }) => units[unit].format(Number(value))),
  );
  if (age) {
    return {
      parts,
      text,
      spoken: formatAgeSpoken(spoken, age.reference),
      iso: new Date(age.at).toISOString(),
    };
  }
  const date = parts[0]?.unit === "d" ? `${parts[0].value}D` : "";
  const time = parts.slice(date ? 1 : 0).map(({ value, unit }) =>
    `${value}${unit.toUpperCase()}`
  ).join("");
  return { parts, text, spoken, iso: `P${date}${time ? `T${time}` : ""}` };
}

/** A completed segment's recorded duration. Unknown bounds stay unknown. */
export function segmentDuration({ start, end }: {
  start?: number;
  end?: number;
}): number | undefined {
  if (start !== undefined && end !== undefined) return Math.max(0, end - start);
}

export function segmentTime(interval: Parameters<typeof segmentDuration>[0]):
  | TimeText
  | undefined {
  const duration = segmentDuration(interval);
  return duration === undefined ? undefined : elapsed(duration);
}

/** One elapsed-time vocabulary for work, progress, idle and ETA; no timers. */
export function elapsed(ms: number): TimeText {
  let seconds = Math.round(Math.max(0, ms) / 100) / 10;
  const parts: TimePart[] = [];
  for (const [unit, size] of [["d", 86400], ["h", 3600], ["m", 60]] as const) {
    const count = Math.floor(seconds / size);
    if (count) parts.push({ value: String(count), unit });
    seconds = Math.round((seconds % size) * 10) / 10;
  }
  if (seconds || !parts.length) {
    parts.push({ value: String(seconds), unit: "s" });
  }
  return build(parts);
}

/** Clocks are supplied by callers; this formatter owns no timer. */
export function age(
  at: number,
  now: number,
  reference: AgeReference = "now",
): TimeText {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  const hours = Math.floor(minutes / 60);
  const parts: TimePart[] = [];
  if (hours >= 24) {
    parts.push({ value: String(Math.floor(hours / 24)), unit: "d" });
  }
  if (hours % 24) parts.push({ value: String(hours % 24), unit: "h" });
  // Active sidebar timers share minute precision below a day.
  // Ordinary quiet/visit/history ages retain their existing hour precision.
  const minutePrecision = reference === "attention" || reference === "run" ||
    reference === "working" || reference === "blocked" ||
    reference === "finished";
  if (minutes % 60 && (hours === 0 || minutePrecision && hours < 24)) {
    parts.push({ value: String(minutes % 60), unit: "m" });
  }
  return build(parts, { at, reference });
}

export function remaining(ms: number, step: "second" | "minute"): TimeText {
  const size = step === "second" ? 1000 : 60_000;
  return elapsed(Math.max(1, Math.ceil(ms / size)) * size);
}

export interface RequestAgeText {
  readonly lead: "Session idle";
  readonly time: TimeText;
}

/** Missing/invalid session activity has no age; observation time is not ask age. */
export function requestIdle(time: number | undefined, now: number):
  | (RequestAgeText & { resume?: string })
  | { lead?: never; time?: never; resume?: never } {
  if (
    time === undefined || !Number.isFinite(time) || time <= 0 ||
    !Number.isFinite(now)
  ) return {};
  const ms = Math.max(0, now - time);
  const result = elapsed(ms);
  return {
    lead: "Session idle",
    time: result,
    ...(ms > 86400_000
      ? { resume: `Resumes work paused ${result.text} ago` }
      : {}),
  };
}

/** Spoken retry facts for the selected breadcrumb. */
export function retryTimingLabel(
  retry: { attempt: number; message?: string; next?: number },
  now: number,
): string {
  const next = retry.next === undefined
    ? undefined
    : remaining(retry.next - now, "second").spoken;
  return [
    `Retrying: attempt ${retry.attempt}`,
    retry.message,
    next && `Next attempt in ${next}`,
  ].filter(Boolean).join(". ");
}
