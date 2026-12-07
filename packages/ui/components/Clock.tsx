// SPDX-License-Identifier: LGPL-3.0-only
import ChromeMeta from "./ChromeMeta.tsx";
import { TimeFace } from "./TimeText.tsx";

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
  const time = new Date(at).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  if (relativeTo === undefined) return time;
  const date = new Date(at),
    today = new Date(relativeTo),
    yesterday = new Date(relativeTo);
  yesterday.setDate(yesterday.getDate() - 1);
  return date.toDateString() === today.toDateString()
    ? time
    : date.toDateString() === yesterday.toDateString()
    ? `Yesterday ${time}`
    : `${
      date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    } ${time}`;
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
  const date = () => new Date(props.at);
  return (
    <ChromeMeta class={props.class}>
      <TimeFace
        datetime={date().toISOString()}
        title={clockTitle(props.at)}
        recordTime={props["data-record-time"]}
      >
        {clockText(props.at, props.precise, props.relativeTo)}
      </TimeFace>
    </ChromeMeta>
  );
}
