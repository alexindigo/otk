// SPDX-License-Identifier: LGPL-3.0-only
import { NativeOperationFailure } from "./native-failures.ts";
import type {
  NativeProjectSettingsFact,
  ProjectsNativeCapability,
  ProjectsNativeEditInput,
  WorkspaceFact,
} from "@otk/contract";
import {
  callAction,
  type Client,
  type NativeOperation,
  refuseAction,
} from "./client.ts";
import {
  type NativeProject,
  projectColors,
  readNativeProject,
} from "./project-presentation.ts";

type ProjectEditField = "name" | "icon" | "color" | "startScript";
type ProjectEditTarget = { directory: string; projectID: string };
type ProjectEditSnapshot = ProjectEditTarget & {
  iconSource?: string;
  values: Record<ProjectEditField, string>;
  fields: ProjectEditField[];
  colors: NonNullable<NativeProjectSettingsFact["colors"]>;
  hints: NonNullable<NativeProjectSettingsFact["hints"]>;
};
type ProjectPatch = ProjectsNativeEditInput["patch"];

/** Stock native PATCH is unconditional, so check the base before dispatch. */
function assertProjectEditBase(
  target: ProjectEditTarget,
  current:
    & Pick<ProjectEditSnapshot, "projectID" | "directory" | "fields">
    & { values?: ProjectEditSnapshot["values"] },
  patch: ProjectPatch,
  expected?: ProjectPatch,
): void {
  const fields = Object.keys(patch) as ProjectEditField[];
  if (
    current.projectID !== target.projectID ||
    current.directory !== target.directory ||
    fields.some((field) => !current.fields.includes(field))
  ) {
    refuseAction(
      "project.target",
      "The project or its writable fields changed. Reopen project settings.",
    );
  }
  if (
    expected &&
    fields.some((field) => current.values?.[field] !== expected[field])
  ) {
    throw new NativeOperationFailure(
      "rejected",
      "project.conflict",
      undefined,
      {
        reason: "A setting changed elsewhere before it could be saved.",
        recovery: "Review the current value before saving again.",
      },
    );
  }
}

/** Capabilities come from this installed server's API schema, not the V1 label. */
export function writableProjectFields(
  doc: {
    paths?: Record<
      string,
      {
        patch?: {
          requestBody?: {
            content?: Record<
              string,
              { schema?: { properties?: Record<string, unknown> } }
            >;
          };
        };
      }
    >;
  },
): ProjectEditField[] {
  const properties =
    doc.paths?.["/project/{projectID}"]?.patch?.requestBody?.content
      ?.["application/json"]?.schema?.properties ?? {};
  return [
    ...("name" in properties ? ["name" as const] : []),
    ...("icon" in properties ? ["icon" as const, "color" as const] : []),
    ...("commands" in properties ? ["startScript" as const] : []),
  ];
}
export function projectEditor(
  client: Client,
  changed: (project: NativeProject) => void,
  generation: () => number = () => 0,
): {
  read(directory: string, signal?: AbortSignal): Promise<ProjectEditSnapshot>;
  prepare(
    target: ProjectEditTarget,
    patch: ProjectPatch,
    signal?: AbortSignal,
    expected?: ProjectPatch,
  ): Promise<(operation?: NativeOperation) => Promise<ProjectEditSnapshot>>;
} {
  let schema: { generation: number; fields: ProjectEditField[] } | undefined;
  async function fields(signal?: AbortSignal) {
    const current = generation();
    if (schema?.generation === current) return schema.fields;
    const doc = await client.json<Parameters<typeof writableProjectFields>[0]>(
      "/doc",
      { lane: "interactive", signal },
    );
    const fields = writableProjectFields(doc);
    if (current === generation()) schema = { generation: current, fields };
    return fields;
  }
  function snapshot(
    project: NativeProject,
    directory: string,
    fields: ProjectEditField[],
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
      fields,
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
  return {
    async read(directory, signal) {
      const [project, writable] = await Promise.all([
        readNativeProject(client, directory, signal),
        fields(signal),
      ]);
      return snapshot(project, directory, writable);
    },
    async prepare(target, patch, signal, expected) {
      const current = generation();
      const directory = target.directory;
      const [project, writable] = await Promise.all([
        expected ? readNativeProject(client, directory, signal) : undefined,
        fields(signal),
      ]);
      const baseline = project ? snapshot(project, directory, writable) : {
        directory,
        projectID: (await client.json<{ id: string }>("/project/current", {
          lane: "interactive",
          query: { directory },
          signal,
        })).id,
        fields: writable,
      };
      assertProjectEditBase(target, baseline, patch, expected);
      return async (operation) => {
        if (current !== generation()) {
          throw new NativeOperationFailure(
            "unavailable",
            "native.unavailable",
            new Error("Native connection changed"),
          );
        }
        const project = await client.json<NativeProject>(
          `/project/${encodeURIComponent(target.projectID)}`,
          {
            lane: "interactive",
            method: "PATCH",
            query: { directory: target.directory },
            operation,
            body: {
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
            },
          },
        );
        const result = project?.id
          ? snapshot(project, target.directory, writable)
          : undefined;
        if (
          result?.projectID !== target.projectID ||
          Object.entries(patch).some(([field, value]) =>
            result.values[field as ProjectEditField] !== value
          )
        ) {
          throw new NativeOperationFailure(
            "unknown",
            "project.readback",
            new Error("Native project PATCH result differs"),
          );
        }
        if (current === generation()) changed(project);
        return result;
      };
    },
  };
}

function projectWorkspace(workspace: WorkspaceFact): string {
  if (workspace.kind !== "directory" || !workspace.path) {
    return refuseAction("params", "A native directory is required.");
  }
  return workspace.path;
}

function projectSettings(
  value: ProjectEditSnapshot,
): NativeProjectSettingsFact {
  return {
    project: {
      id: value.projectID,
      name: value.values.name,
      color: value.values.color,
    },
    workspace: { kind: "directory", path: value.directory },
    iconSource: value.iconSource,
    values: value.values,
    fields: value.fields,
    colors: value.colors,
    hints: value.hints,
  };
}

export function contractProjectEditor(
  port: ReturnType<typeof projectEditor>,
): ProjectsNativeCapability {
  return {
    async read({ workspace }, { signal }) {
      return {
        settings: projectSettings(
          await port.read(projectWorkspace(workspace), signal),
        ),
      };
    },
    edit: ({ workspace, projectID, patch, expected }, call) =>
      callAction(call, async (operation) => {
        const run = await port.prepare(
          { directory: projectWorkspace(workspace), projectID },
          patch,
          operation.signal,
          expected,
        );
        return { settings: projectSettings(await run(operation)) };
      }),
  };
}
