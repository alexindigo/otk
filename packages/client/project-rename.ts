// SPDX-License-Identifier: LGPL-3.0-only
import {
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { createInlineRename, type InlineRename } from "./inline-rename.ts";
import type { StateFactory } from "./state.ts";

export interface ProjectRenameTarget {
  sidecarId: string;
  directory: string;
  projectID: string;
  title: string;
}

export interface ProjectRename extends InlineRename<ProjectRenameTarget> {
  reset(target: ProjectRenameTarget): Promise<void>;
}

export function createProjectRename(o: {
  update(target: ProjectRenameTarget, name: string): Promise<unknown>;
  factory?: StateFactory;
  reportOperation?: OperationReportPort;
}): ProjectRename {
  const reportFailure = (error: unknown, target: ProjectRenameTarget) => {
    const failure = failureValue(error, {
      action: "project.rename",
      actionLabel: "Renaming project",
      target: {
        directory: target.directory,
        label: target.title,
        sidecarId: target.sidecarId,
      },
      reason: "Couldn't rename the project.",
    });
    if (failure) o.reportOperation?.(operationFailure(failure));
    return failure;
  };
  const owner = createInlineRename<ProjectRenameTarget>({
    same: (a, b) =>
      a.sidecarId === b.sidecarId && a.directory === b.directory &&
      a.projectID === b.projectID,
    rename: o.update,
    // project.update already confirms the write by native readback. A checkout
    // label publication (possibly a newer name) is not part of that receipt.
    factory: o.factory,
    validate: (name) =>
      name
        ? undefined
        : "Enter a name. Reset name in the row menu restores the folder name.",
    failure: reportFailure,
  });
  return {
    ...owner,
    get editing() {
      return owner.editing;
    },
    // Once submitted, Escape or a second row's Rename cannot dismiss an
    // outcome that may still be in flight. Only an unsent draft can cancel.
    start(target) {
      if (owner.state.pendingTitle === undefined) owner.start(target);
    },
    cancel() {
      if (owner.state.pendingTitle === undefined) owner.cancel();
    },
    async reset(target) {
      try {
        await o.update(target, "");
      } catch (cause) {
        reportFailure(cause, target);
        throw cause;
      }
    },
  };
}
