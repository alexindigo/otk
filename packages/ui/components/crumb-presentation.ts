// SPDX-License-Identifier: LGPL-3.0-only
import { type CrumbRowItem, lampRunning } from "@otk/client";
import { location } from "./selection.ts";
import type { LightState } from "./status-light.ts";
import type { TitleFieldData } from "./TitleEditor.tsx";

export type CrumbItem = CrumbRowItem & {
  href?: string;
  light: LightState;
  tooltip?: string;
  retryLabel?: string;
  retryText?: () => string | undefined;
  editing?: TitleFieldData;
  pendingTitle?: string;
};

/** Resolve a crumb's retry countdown lazily so 1s ticks stay on the retrying crumb. */
export function crumbRetryLabel(
  item: Pick<CrumbItem, "retryLabel" | "retryText">,
  measure = false,
): string | undefined {
  if (measure) return undefined;
  return item.retryText ? item.retryText() : item.retryLabel;
}

export function crumbTitle(value: string, measure: boolean) {
  const split = value.search(/\s/);
  const tail = split < 0 ? "" : value.slice(split).trim();
  return {
    first: split < 0 ? value : value.slice(0, split),
    tail: measure ? tail.slice(-1) : tail,
  };
}

/** The pending request uses the same busy title face at every width. */
export function showCompactCrumbTitle(
  item: Pick<CrumbItem, "pendingTitle">,
  compact: boolean,
  menu: boolean,
) {
  return item.pendingTitle === undefined && !menu && compact;
}

/** Measurement faces use the same geometry, without the live lamp paint. */
export function crumbPresentation(
  item: CrumbItem,
  menu = false,
  measure = false,
) {
  const session = "sessionID" in item ? item : undefined;
  const waiting = "waiting" in item ? item.waiting : undefined;
  return {
    title: item.pendingTitle ?? item.title,
    separator: !menu && item.childOfPrevious,
    place: location({
      class: "otk-session-crumb otk-task-member-control" +
        (menu ? "" : " otk-navigation"),
      current: item.current && !menu,
    }),
    attributes: {
      "data-crumb": menu ? undefined : session?.sessionID,
      "data-depth": session?.depth,
      "data-helper": session && String(session.helper),
      "data-crumb-kind": session?.kind,
      "data-crumb-path": session && String(session.activePath),
    },
    light: measure ? "none" as const : item.light,
    running: measure ? false : lampRunning(item.lamp),
    dependencies: measure ? undefined : item.dependencies,
    unsentDrafts: measure ? undefined : item.unsentDrafts,
    retryLabel: measure ? undefined : item.retryLabel,
    waitingLight: waiting?.phase === "failed"
      ? "error" as const
      : waiting?.phase === "ready"
      ? "connected" as const
      : waiting && waiting.phase !== "draft"
      ? "connecting" as const
      : undefined,
  };
}

export function crumbRowPresentation(items: readonly CrumbItem[]) {
  return {
    current: items.find((item) => item.current)?.key,
    editor: items.find((item) => item.editing)?.key,
    required: items.filter((item) =>
      item.required || item.current || item.editing
    )
      .map((item) => item.key),
  };
}
