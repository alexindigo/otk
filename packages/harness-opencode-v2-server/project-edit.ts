// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertProjectEditBase,
  OperationFailure,
  type ProjectEditCapability,
  type ProjectEditSnapshot,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { V2Client } from "./client.ts";
import {
  type NativeProject,
  projectColors,
  readNativeProject,
} from "./project-presentation.ts";
const fields = ["name", "icon", "color", "startScript"] as const;
function snapshot(
  project: NativeProject,
  directory: string,
): ProjectEditSnapshot {
  return {
    directory,
    projectID: project.id,
    iconSource: project.icon?.url,
    values: {
      name: project.name ?? "",
      icon: project.icon?.override ?? "",
      color: project.icon?.color ?? "",
      startScript: project.commands?.start ?? "",
    },
    fields: [...fields],
    colors: Object.entries(projectColors).filter(([name]) =>
      !["mint", "lime"].includes(name)
    ).map(([value, color]) => ({
      value,
      color,
      label: value[0].toUpperCase() + value.slice(1),
    })),
    hints: [{
      variable: "$OPENCODE_WORKTREE_BASE",
      description: "Base worktree",
    }, { variable: "$OPENCODE_WORKTREE_PATH", description: "New worktree" }],
  };
}
export function projectEditor(
  client: () => V2Client,
  changed: (project: NativeProject) => void,
): ProjectEditCapability {
  return {
    async read(directory, signal) {
      const project = await readNativeProject(client(), directory, signal);
      if (!project) {
        throw new HarnessError(
          "project.missing",
          "That project is no longer available.",
        );
      }
      return snapshot(project, directory);
    },
    async prepare(target, patch, signal, expected) {
      const c = client();
      const directory = target.directory;
      const project = expected
        ? await readNativeProject(c, directory, signal)
        : undefined;
      const baseline = project ? snapshot(project, directory) : {
        directory,
        projectID: expected ? "" : (await c.read(
          (api) => api.location.get({ location: { directory } }, { signal }),
          signal,
          "interactive",
        )).project.id,
        fields: [...fields],
      };
      assertProjectEditBase(target, baseline, patch, expected);
      return async (operation) => {
        if (client() !== c) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            new Error("Native connection changed"),
          );
        }
        const project = await c.effect((api) =>
          api.project.update({
            projectID: target.projectID,
            ...(patch.name === undefined ? {} : { name: patch.name }),
            ...(patch.icon === undefined && patch.color === undefined ? {} : {
              icon: {
                ...(patch.icon === undefined ? {} : { override: patch.icon }),
                ...(patch.color === undefined ? {} : { color: patch.color }),
              },
            }),
            ...(patch.startScript === undefined
              ? {}
              : { commands: { start: patch.startScript } }),
          }), operation);
        const result = project?.id
          ? snapshot(project, target.directory)
          : undefined;
        if (
          result?.projectID !== target.projectID ||
          Object.entries(patch).some(([field, value]) =>
            result.values[field as keyof typeof result.values] !== value
          )
        ) {
          throw new OperationFailure(
            "unknown",
            "project.readback",
            new Error("Native project PATCH result differs"),
          );
        }
        changed(project);
        return result;
      };
    },
  };
}
