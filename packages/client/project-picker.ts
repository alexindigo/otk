// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectRecord, RpcParams, RpcResult } from "@otk/protocol";
import {
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { createState, type StateFactory } from "./state.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import type { Selection } from "./session.ts";

export { previewProjectDirectory, projectBaseTemplate } from "@otk/protocol";

export type ProjectAddition = RpcParams<"projects.add"> & {
  sidecarId: string;
  programID?: string;
};

export interface ProjectPickerConnection {
  sidecarId: string;
  key: unknown;
  connected: boolean;
}
export interface ProjectPickerState {
  connected: boolean;
  paths: string[];
  loading: boolean;
  error: FailureValue;
}
export interface ProjectPickerOwner {
  readonly state: ProjectPickerState;
  subscribe(listener: (state: ProjectPickerState) => void): () => void;
  connect(connection?: ProjectPickerConnection): void;
  ready(): Promise<void>;
  refresh(): Promise<void>;
  add(project: ProjectAddition): Promise<void>;
  dispose(): void;
}

/** Extract a complete ProjectRecord from a committed projects.add reply. */
export function addedProjectRecord(
  value:
    & Pick<RpcResult<"projects.add">, "directory">
    & Partial<
      Pick<
        ProjectRecord,
        "added" | "inactive" | "lastVisit" | "inactiveAt" | "policy"
      >
    >,
): ProjectRecord | undefined {
  if (
    typeof value.added !== "boolean" ||
    typeof value.inactive !== "boolean" ||
    typeof value.lastVisit !== "number"
  ) return undefined;
  return {
    directory: value.directory,
    added: value.added,
    inactive: value.inactive,
    lastVisit: value.lastVisit,
    ...(value.inactiveAt === undefined ? {} : { inactiveAt: value.inactiveAt }),
    ...(value.policy === undefined ? {} : { policy: value.policy }),
  };
}

/** Directory discovery and captured add intent for one project-picker lifetime. */
export function createProjectPicker(options: {
  connection(): ProjectPickerConnection;
  scan(sidecarId: string, signal: AbortSignal): Promise<string[]>;
  add(
    sidecarId: string,
    params: RpcParams<"projects.add">,
  ): Promise<
    & Pick<
      RpcResult<"projects.add">,
      "directory" | "otkProjectID" | "sessionID"
    >
    & Partial<
      Pick<
        ProjectRecord,
        "added" | "inactive" | "lastVisit" | "inactiveAt" | "policy"
      >
    >
  >;
  assign(
    sidecarId: string,
    params: RpcParams<"programs.assign">,
  ): Promise<void>;
  admit?(sidecarId: string, project: ProjectRecord): void;
  open(project: ProjectSelection): void;
  openSession?(selection: Selection): void;
  close(): void;
  factory?: StateFactory;
  reportOperation?: OperationReportPort;
}): ProjectPickerOwner {
  let current: ProjectPickerState = {
    connected: false,
    paths: [],
    loading: false,
    error: "",
  };
  const store = (options.factory ?? createState)({ revision: 0 });
  const update = (change: Partial<ProjectPickerState>) => {
    current = { ...current, ...change };
    store.update((state) => {
      state.revision++;
    });
  };
  let alive = true, generation = 0, attempted = -1;
  let connection: ProjectPickerConnection | undefined;
  let pending: { work: Promise<void>; abort: AbortController } | undefined;
  let addition: { project: ProjectAddition; work: Promise<void> } | undefined;
  let changed!: () => void;
  let invalidated = new Promise<void>((resolve) => {
    changed = resolve;
  });
  const refresh = (): Promise<void> => {
    if (!alive || !connection?.connected) return Promise.resolve();
    if (pending) return pending.work;
    const at = generation,
      sidecarId = connection.sidecarId,
      abort = new AbortController();
    attempted = at;
    const work = Promise.resolve().then(() => {
      if (abort.signal.aborted) throw new Error("Project scan cancelled");
      return options.scan(sidecarId, abort.signal);
    }).then((paths) => {
      connect();
      if (alive && at === generation) update({ paths: paths.slice() });
    }).catch((error: unknown) => {
      connect();
      if (alive && at === generation) {
        const failure = failureValue(error, {
          action: "projects.scan",
          target: { sidecarId },
        });
        if (failure) options.reportOperation?.(operationFailure(failure));
        update({ error: failure });
      }
    }).finally(() => {
      if (alive && at === generation) {
        pending = undefined;
        update({ loading: false });
      }
    });
    pending = { work, abort };
    update({ loading: true, error: "" });
    return work;
  };
  const connect = (next = options.connection()) => {
    if (!alive) return;
    if (
      connection && next.sidecarId === connection.sidecarId &&
      Object.is(next.key, connection.key) &&
      next.connected === connection.connected
    ) return;
    connection = { ...next };
    generation++;
    pending?.abort.abort();
    pending = undefined;
    attempted = -1;
    changed();
    invalidated = new Promise<void>((resolve) => {
      changed = resolve;
    });
    update({ connected: next.connected, paths: [], loading: false, error: "" });
    void refresh();
  };
  return {
    get state(): ProjectPickerState {
      void store.state.revision;
      return current;
    },
    subscribe: (listener) => store.subscribe(() => listener(current)),
    connect,
    async ready() {
      while (alive) {
        connect();
        if (!connection?.connected) return;
        const at = generation;
        await Promise.race([
          pending?.work ?? (attempted === at ? Promise.resolve() : refresh()),
          invalidated,
        ]);
        connect();
        if (at === generation && !current.loading) return;
      }
    },
    refresh() {
      connect();
      return refresh();
    },
    add(input) {
      if (!alive) return Promise.reject(new Error("Project picker is closed"));
      const project = { ...input, directory: input.directory?.trim() };
      if (addition) {
        return project.sidecarId === addition.project.sidecarId &&
            project.directory === addition.project.directory &&
            project.name === addition.project.name &&
            project.create === addition.project.create &&
            project.programID === addition.project.programID
          ? addition.work
          : Promise.reject(
            new Error("Project addition is already in progress"),
          );
      }
      const { sidecarId, programID, create, name, directory } = project;
      const work = Promise.resolve().then(() => {
        if (!alive) return;
        return options.add(
          sidecarId,
          directory === undefined ? { name, create } : { directory, create },
        );
      }).then(async (added) => {
        if (!added) return;
        const record = addedProjectRecord(added);
        if (programID) {
          if (!added.otkProjectID) {
            if (record) options.admit?.(sidecarId, record);
            throw new Error("The added project has no saved project ID.");
          }
          try {
            await options.assign(sidecarId, {
              project: added.otkProjectID,
              program: programID,
            });
          } catch (error) {
            if (record) options.admit?.(sidecarId, record);
            throw error;
          }
        }
        if (record) options.admit?.(sidecarId, record);
        if (!alive) return;
        if (added.sessionID && options.openSession) {
          options.openSession({
            sidecarId,
            sessionID: added.sessionID,
          });
        } else {
          options.open({
            sidecarId,
            directory: added.directory,
          });
        }
        options.close();
      }).finally(() => {
        addition = undefined;
      });
      addition = { project, work };
      return work;
    },
    dispose() {
      alive = false;
      generation++;
      pending?.abort.abort();
      pending = undefined;
      changed();
    },
  };
}
