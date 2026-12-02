// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ExecutionConflict,
  type ExecutionProfile,
  type ExecutionScope,
  type ExecutionState,
  OTHER_CONTAINER_PROGRAM,
  type ProgramMembership,
  type ProgramsFrame,
  type ServerFrame,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import {
  operationNotice,
  type OperationReportPort,
} from "./failure-features.ts";

export interface ProjectProgram {
  id: string | null;
  by: ProgramMembership["by"];
}
export interface ProgramsReplica {
  readonly ready: boolean;
  readonly auto: boolean;
  readonly containerSettings: ProgramsFrame["containerSettings"];
  readonly programs: readonly Readonly<ProgramsFrame["programs"][number]>[];
  execution(scope: ExecutionScope): ExecutionState | undefined;
  effective(projectID: string): ExecutionState | undefined;
  profiles(): readonly ExecutionProfile[];
  overrides(scope: ExecutionScope): readonly ExecutionState[];
  profile(key: string | undefined): ExecutionProfile | undefined;
  member(id: string): ProjectProgram | undefined;
  receive(frame: ServerFrame): void;
  settled(revision: number): Promise<void>;
  stop(): void;
}

/** Per-sidecar replica. Membership, including explicit Other, is never inferred. */
export function createPrograms(
  factory: StateFactory = createState,
  report?: OperationReportPort,
  sidecarId?: string,
  openProjectSettings?: (
    target: { directory: string; projectID: string },
  ) => void | Promise<void>,
): ProgramsReplica {
  const clock = factory({ revision: 0 });
  let frame: ProgramsFrame | undefined;
  let members = new Map<string, ProjectProgram>();
  const waiters = new Set<{
    revision: number;
    resolve(): void;
    reject(error: Error): void;
  }>();
  function reset() {
    frame = undefined;
    members.clear();
    clock.update((s) => s.revision = 0);
    for (const waiter of waiters) {
      waiter.reject(new Error("Programs connection changed"));
    }
    waiters.clear();
  }
  return {
    get ready() {
      return clock.state.revision > 0;
    },
    get auto() {
      return clock.state.revision > 0 && !!frame?.auto;
    },
    get containerSettings() {
      void clock.state.revision;
      return frame?.containerSettings;
    },
    get programs(): ReadonlyArray<Readonly<ProgramsFrame["programs"][number]>> {
      void clock.state.revision;
      return frame?.programs ?? [];
    },
    execution(scope) {
      void clock.state.revision;
      return frame?.execution?.find((entry) =>
        entry.scope.kind === scope.kind && entry.scope.id === scope.id
      );
    },
    effective(projectID) {
      return this.execution({ kind: "project", id: projectID });
    },
    profiles() {
      void clock.state.revision;
      return frame?.profiles ?? [];
    },
    overrides(scope) {
      void clock.state.revision;
      return frame?.execution?.filter((entry) =>
        entry.scope.kind === "project" &&
        entry.setting.mode !== "inherit" &&
        entry.parentScope?.id === scope.id &&
        entry.parentScope.kind === scope.kind
      ) ?? [];
    },
    profile(key) {
      return this.profiles().find((profile) => profile.key === key);
    },
    member(id: string): ProjectProgram | undefined {
      void clock.state.revision;
      return members.get(id);
    },
    receive(next: ServerFrame) {
      if (next.t === "welcome") reset();
      if (next.t === "execution.conflict") {
        const choice = (setting: ExecutionConflict["kept"]) =>
          setting.mode === "inherit"
            ? "Inherit"
            : setting.mode === "host"
            ? "Host"
            : `Container: ${
              templateLabel(
                frame?.containerSettings?.templates ?? [],
                setting.template,
              )
            }`;
        const survivor = next.survivorName ?? next.directory;
        const retired = next.retiredName ?? "the other project";
        report?.(
          operationNotice("conflict", `Merged ${retired} into ${survivor}`, {
            recover: openProjectSettings && {
              label: "Project settings",
              run: () =>
                openProjectSettings({
                  directory: next.directory,
                  projectID: next.survivor,
                }),
            },
            facts: {
              action: "execution.set",
              target: { sidecarId, directory: next.directory },
              reason: `${survivor} kept its setting: ${
                choice(next.kept)
              }. ${retired} used ${
                choice(next.discarded)
              }; that setting was not applied. Existing sessions stay where they run.`,
            },
          }),
        );
        return;
      }
      if (next.t !== "programs" || next.revision <= clock.state.revision) {
        return;
      }
      frame = next;
      const previous = members;
      members = new Map(
        Object.entries(next.members).map(([project, { program, by }]) => {
          const old = previous.get(project);
          return [
            project,
            old && old.id === program && old.by === by
              ? old
              : { id: program, by },
          ];
        }),
      );
      clock.update((s) => s.revision = next.revision);
      for (const waiter of waiters) {
        if (waiter.revision <= next.revision) {
          waiters.delete(waiter);
          waiter.resolve();
        }
      }
    },
    settled(revision: number): Promise<void> {
      if (clock.state.revision >= revision) return Promise.resolve();
      return new Promise((resolve, reject) =>
        waiters.add({ revision, resolve, reject })
      );
    },
    stop: reset,
  };
}

export const otherExecutionScope = {
  kind: "other",
  id: OTHER_CONTAINER_PROGRAM,
} as const;

export function templateLabel(
  templates: readonly import("@otk/protocol").ProgramTemplate[],
  name: string,
): string {
  const row = templates.find((entry) => entry.name === name);
  return row && "label" in row ? row.label : name;
}
