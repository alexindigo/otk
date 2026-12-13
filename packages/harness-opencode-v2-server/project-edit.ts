// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ContractFailure,
  NativeProjectSettingsFact,
  ProjectsNativeCapability,
  ProjectsNativeEditInput,
  WorkspaceFact,
} from "@otk/contract";
import {
  assertProjectEditBase,
  OperationFailure,
  type ProjectEditSnapshot,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import { nativeEffect, type V2Client } from "./client.ts";
import {
  type NativeProject,
  projectColors,
  readNativeProject,
} from "./project-presentation.ts";
const fields = ["name", "icon", "color", "startScript"] as const;

function projectDirectory(workspace: WorkspaceFact): string {
  if (workspace.kind !== "directory" || !workspace.path) {
    throw {
      outcome: "rejected",
      code: "params",
      text: "A project directory is required.",
    } satisfies ContractFailure;
  }
  return workspace.path;
}

function settingsFact(
  snapshot: ProjectEditSnapshot,
): NativeProjectSettingsFact {
  return {
    project: { id: snapshot.projectID },
    workspace: { kind: "directory", path: snapshot.directory },
    iconSource: snapshot.iconSource,
    values: snapshot.values,
    fields: snapshot.fields,
    colors: snapshot.colors,
    hints: snapshot.hints,
  };
}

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
): Required<Pick<ProjectsNativeCapability, "read" | "edit">> {
  async function read(directory: string, signal?: AbortSignal) {
    const project = await readNativeProject(client(), directory, signal);
    if (!project) {
      throw new HarnessError(
        "project.missing",
        "That project is no longer available.",
      );
    }
    return snapshot(project, directory);
  }
  return {
    async read({ workspace }, { signal }) {
      return {
        settings: settingsFact(await read(projectDirectory(workspace), signal)),
      };
    },
    async edit({ workspace, projectID, patch, expected }, call) {
      const directory = projectDirectory(workspace);
      const effect = await prepare(
        { directory, projectID },
        patch,
        call.signal,
        expected,
      );
      return { settings: settingsFact(await effect(nativeEffect(call))) };
    },
  };
  async function prepare(
    target: { directory: string; projectID: string },
    patch: ProjectsNativeEditInput["patch"],
    signal?: AbortSignal,
    expected?: ProjectsNativeEditInput["expected"],
  ) {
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
    return async function edit(operation?: ReturnType<typeof nativeEffect>) {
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
  }
}
