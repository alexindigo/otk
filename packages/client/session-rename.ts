// SPDX-License-Identifier: LGPL-3.0-only
import { failureValue, type OperationReportPort } from "./failure-features.ts";
import {
  createInlineRename,
  type InlineRename,
  type InlineRenameState,
} from "./inline-rename.ts";
import type { Selection } from "./session.ts";
import type { StateFactory } from "./state.ts";

export type RenameOrigin = "tab" | "chip" | "row";
export interface RenameTarget extends Selection {
  title: string;
  directory?: string;
  /** The Sessions panel's project, which may contain a nested session directory. */
  projectDirectory?: string;
}
type ActiveRename = RenameTarget & { origin: RenameOrigin };
export type SessionRenameState = InlineRenameState<ActiveRename>;
export interface SessionRename
  extends Omit<InlineRename<ActiveRename>, "start" | "matches"> {
  pendingWrites?(
    target: Selection,
  ): import("./session-writes.ts").SessionWrite[];
  requestedTitle?(target: Selection): string | undefined;
  start(target: RenameTarget, origin: RenameOrigin): void;
  matches(target: Omit<RenameTarget, "title">, origin: RenameOrigin): boolean;
}

export function createSessionRename(o: {
  rename(target: Selection, title: string): Promise<unknown>;
  factory?: StateFactory;
  reportOperation?: OperationReportPort;
  title?(target: Selection): string | undefined;
  deleted?(target: Selection): boolean;
  pendingWrites?: SessionRename["pendingWrites"];
}): SessionRename {
  const owner = createInlineRename<ActiveRename>({
    same: (a, b) =>
      a.origin === b.origin && a.sidecarId === b.sidecarId &&
      a.sessionID === b.sessionID &&
      (a.origin !== "row" || a.projectDirectory === b.projectDirectory),
    rename: o.rename,
    current: o.title,
    factory: o.factory,
    reportOperation: o.reportOperation,
    failure: (error, target) =>
      failureValue(error, {
        action: "session.rename",
        target: { ...target, label: target.title },
      }),
  });
  return {
    ...owner,
    pendingWrites: o.pendingWrites,
    requestedTitle: (target) =>
      o.pendingWrites?.(target).find((write) => write.kind === "rename")?.title,
    get editing() {
      return owner.editing;
    },
    start: (target, origin) => owner.start({ ...target, origin }),
    matches: (target, origin) =>
      owner.matches({ ...target, title: "", origin }),
    observe() {
      const target = owner.state.editing;
      if (target && o.deleted?.(target)) owner.cancel();
      else owner.observe();
    },
  };
}
