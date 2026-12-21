// SPDX-License-Identifier: LGPL-3.0-only
import { createContext, Show, useContext } from "solid-js";
import {
  clockRangeTextWith,
  clockTextWith,
  isKnownClockInstant,
} from "./clock-day.ts";
import ChromeMeta from "./ChromeMeta.tsx";
import { TimeFace } from "./TimeText.tsx";

export { calendarDayDistance, localDayStart } from "./clock-day.ts";

export const ClockDayContext = createContext<(() => number) | null>(null);

export function useClockDay(): (() => number) | null {
  return useContext(ClockDayContext);
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatDate(at: number, includeYear: boolean): string {
  return new Date(at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: includeYear ? "numeric" : undefined,
  });
}

export function clockText(
  at: number,
  precise = false,
  relativeTo?: number,
): string {
  if (precise) {
    return new Date(at).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      fractionalSecondDigits: 3,
      timeZoneName: "short",
    });
  }
  return clockTextWith(at, relativeTo, formatTime, formatDate);
}

export function clockRangeText(
  first: number,
  last?: number,
  relativeTo?: number,
): string {
  return clockRangeTextWith(
    first,
    last,
    relativeTo,
    " - ",
    formatTime,
    formatDate,
  );
}

export function clockTitle(at: number): string {
  return new Date(at).toLocaleString(undefined, { timeZoneName: "short" });
}

/** One local-time presentation for transcript instants; the title keeps the date. */
export default function Clock(
  props: {
    at: number;
    class?: string;
    precise?: boolean;
    relativeTo?: number;
    "data-record-time"?: string;
  },
) {
  const today = useClockDay();
  return (
    <Show when={isKnownClockInstant(props.at) && props.at}>
      {(at) => (
        <ChromeMeta class={props.class}>
          <TimeFace
            datetime={new Date(at()).toISOString()}
            title={clockTitle(at())}
            recordTime={props["data-record-time"]}
          >
            {clockText(at(), props.precise, props.relativeTo ?? today?.())}
          </TimeFace>
        </ChromeMeta>
      )}
    </Show>
  );
}
