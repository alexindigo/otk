// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CrumbRowItem,
  hashFor,
  lamp,
  metaList,
  type ProjectSelection,
  retryTimingLabel,
  type SessionRename,
} from "@otk/client";
import type { CrumbItem } from "./crumb-presentation.ts";

/** Bind the projected retry to the current conversation, not the row position. */
export function currentCrumbRetry(row: CrumbRowItem) {
  return row.current && "sessionID" in row ? row.actions.retry : undefined;
}

export function bindCrumbItem(
  row: CrumbRowItem,
  project: ProjectSelection,
  rename: SessionRename | undefined,
  now: () => number,
  options?: { liveRetry?: boolean },
): CrumbItem {
  const light = lamp(row.lamp);
  if (!("sessionID" in row)) return { ...row, light };
  const identity = {
    sidecarId: project.sidecarId,
    sessionID: row.sessionID,
  };
  const field = rename?.matches(identity, "chip") ? rename.state : undefined;
  const retry = currentCrumbRetry(row);
  return {
    ...row,
    light,
    href: hashFor(identity),
    tooltip: metaList([row.title, project.directory]),
    editing: field && rename?.editing ? field : undefined,
    pendingTitle: field?.pendingTitle,
    retryLabel: retry && !options?.liveRetry
      ? retryTimingLabel(retry, now())
      : undefined,
    retryText: retry && options?.liveRetry
      ? () => retryTimingLabel(retry, now())
      : undefined,
  };
}
