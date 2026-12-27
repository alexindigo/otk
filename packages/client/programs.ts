// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type ContainerPathEdit,
  type ContainerPathField,
  containerPathFields,
  type ExecutionConflict,
  type ExecutionProfile,
  type ExecutionScope,
  type ExecutionState,
  OTHER_CONTAINER_PROGRAM,
  type Program,
  type ProgramMembership,
  type ProgramsFrame,
  type ProgramTemplate,
  type RpcParams,
  type RpcResult,
  type ServerFrame,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { browserStorage, tryStorageOperation } from "./browser-storage.ts";
import {
  operationFailure,
  operationNotice,
  type OperationReportPort,
} from "./failure-features.ts";
import {
  admittedIntent,
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";
import type { SidecarConnection } from "./connection.ts";

export type ProgramCollectionMethod =
  | "programs.create"
  | "programs.rename"
  | "programs.delete"
  | "programs.move"
  | "programs.assign";
type Choice = {
  [M in ProgramCollectionMethod]: { method: M; params: RpcParams<M> };
}[ProgramCollectionMethod];
type Result = RpcResult<ProgramCollectionMethod>;
type Pending = HeldIntent<Choice> & {
  done?: PromiseWithResolvers<Result>;
  running?: boolean;
};

export function collectionProgramMethod(
  method: string,
): method is ProgramCollectionMethod {
  return [
    "programs.create",
    "programs.rename",
    "programs.delete",
    "programs.move",
    "programs.assign",
  ].includes(method);
}

function decodeProgramChoice(value: unknown): Choice {
  const choice = value as Choice;
  if (
    !choice || !collectionProgramMethod(choice.method) || !choice.params ||
    typeof choice.params !== "object"
  ) {
    throw new Error("Invalid saved program intent");
  }
  return choice;
}

function programChoiceKey(choice: Choice, intent: string): string {
  if (choice.method === "programs.create") return `create:${intent}`;
  if (choice.method === "programs.assign") {
    return `project:${choice.params.project}`;
  }
  return `program:${choice.params.id}`;
}

function projectProgramChoices(
  rows: readonly Program[],
  choices: readonly Pending[],
): readonly Program[] {
  for (const { intent, value } of choices) {
    if (value.method === "programs.create") {
      rows = [...rows, {
        id: `pending:${intent.key}`,
        name: value.params.name,
        named: true,
        origin: "user",
      }];
    } else if (value.method === "programs.rename") {
      const { id, name } = value.params;
      rows = rows.map((row) =>
        row.id === id ? { ...row, name, named: true } : row
      );
    } else if (value.method === "programs.move") {
      const { id } = value.params;
      const target = "before" in value.params
        ? value.params.before
        : value.params.after;
      const row = rows.find((item) => item.id === id);
      if (!row || target === id) continue;
      const rest = rows.filter((item) => item.id !== id);
      const index = rest.findIndex((item) => item.id === target);
      if (index >= 0) {
        rest.splice(index + ("after" in value.params ? 1 : 0), 0, row);
        rows = rest;
      }
    }
  }
  return rows;
}

function requestedMembership(
  choices: readonly Pending[],
  id: string,
): { program?: ProjectProgram } | undefined {
  for (const { intent, value } of choices.toReversed()) {
    if (value.method === "programs.assign" && value.params.project === id) {
      // Only the server can resolve a clear. Keep the projected membership
      // in place and mark it unsettled until the server replies.
      return value.params.program === null
        ? {}
        : { program: { id: value.params.program, by: "user" } };
    }
    if (
      value.method === "programs.create" && value.params.projects?.includes(id)
    ) {
      return { program: { id: `pending:${intent.key}`, by: "user" } };
    }
  }
}

export interface ProjectProgram {
  id: string;
  by: ProgramMembership["by"];
}
export interface ProgramsReplica {
  pathsEditor?(target: PathEditorTarget): ProgramPathsEditor;
  readonly ready: boolean;
  readonly hasData?: boolean;
  readonly auto: boolean;
  readonly containerSettings: ProgramsFrame["containerSettings"];
  readonly programs: readonly Readonly<ProgramsFrame["programs"][number]>[];
  createdProgram?(id: string): boolean;
  retireCreatedProgram?(id: string): void;
  unsettledProgram?(id: string): boolean;
  unsettledProject?(id: string): boolean;
  mutate<M extends ProgramCollectionMethod>(
    method: M,
    params: RpcParams<M>,
  ): Promise<RpcResult<M>>;
  execution(scope: ExecutionScope): ExecutionState | undefined;
  effective(projectID: string): ExecutionState | undefined;
  profiles(): readonly ExecutionProfile[];
  overrides(scope: ExecutionScope): readonly ExecutionState[];
  profile(key: string | undefined): ExecutionProfile | undefined;
  member(id: string): ProjectProgram | undefined;
  receive(frame: ServerFrame): void;
  snapshot?(): ProgramsFrame | undefined;
  seed?(cached: ProgramsFrame): void;
  clearSeed?(): void;
  settled(revision: number): Promise<void>;
  stop(): void;
}

export type PathEditorTarget = { template: string } | { instance: string } | {
  scope: ExecutionScope;
};
export interface ProgramPathsEditor {
  readonly path: string;
  readonly field: ContainerPathField;
  readonly pending: boolean;
  readonly error: string;
  setPath(value: string): void;
  setField(value: ContainerPathField): void;
  add(): Promise<void>;
  edit(change: ContainerPathEdit): Promise<void>;
}

export function createProgramPathsEditor(
  factory: StateFactory,
  save: (edit: ContainerPathEdit) => Promise<void>,
  key?: string,
): ProgramPathsEditor {
  const storage = key && typeof document !== "undefined"
    ? browserStorage("sessionStorage")
    : null;
  const saved = key && storage
    ? tryStorageOperation(() => storage.getItem(key), "sessionStorage")
    : null;
  const draft = readPathDraft(saved || null);
  const state = factory({
    path: draft.path,
    field: draft.field,
    pending: false,
    error: "",
  });
  function rememberDraft() {
    if (storage && key) {
      tryStorageOperation(() =>
        storage.setItem(
          key,
          JSON.stringify({ path: state.state.path, field: state.state.field }),
        ), "sessionStorage");
    }
  }
  async function edit(
    change: ContainerPathEdit,
    submittedDraft?: string,
  ): Promise<void> {
    if (state.state.pending) return;
    state.update((s) => {
      s.pending = true;
      s.error = "";
    });
    try {
      await save(change);
      if (submittedDraft === state.state.path) setPath("");
    } catch (error) {
      const failure = operationFailure(error, {
        facts: { actionLabel: "Saving paths" },
      });
      state.update((s) => {
        s.error = failure.facts?.reason ??
          (error instanceof Error ? error.message : "Cannot save paths");
      });
    } finally {
      state.update((s) => {
        s.pending = false;
      });
    }
  }
  function setPath(path: string) {
    state.update((s) => {
      s.path = path;
    });
    rememberDraft();
  }
  return {
    get path() {
      return state.state.path;
    },
    get field() {
      return state.state.field;
    },
    get pending() {
      return state.state.pending;
    },
    get error() {
      return state.state.error;
    },
    setPath,
    setField(field) {
      state.update((s) => {
        s.field = field;
      });
      rememberDraft();
    },
    add: () =>
      edit(
        { field: state.state.field, add: [state.state.path] },
        state.state.path,
      ),
    edit,
  };
}

export function readPathDraft(
  value: string | null,
): { path: string; field: ContainerPathField } {
  if (value) {
    try {
      const draft = parseJson<{ field?: unknown; path?: unknown }>(value);
      const field = containerPathFields.find((item) => item === draft?.field);
      if (field && typeof draft.path === "string") {
        return { field, path: draft.path };
      }
    } catch {
      // Corrupt stored drafts are not valid path inputs.
    }
  }
  return { field: "mounts", path: "" };
}

/** Per-sidecar replica. Only the server resolves automatic membership. */
export function createPrograms(
  factory: StateFactory = createState,
  report?: OperationReportPort,
  sidecarId?: string,
  openProjectSettings?: (
    target: { directory: string; projectID: string },
  ) => void | Promise<void>,
  io?: {
    connection(): SidecarConnection;
    order(frame: import("@otk/protocol").ProjectOrderFrame): void;
  },
): ProgramsReplica {
  const clock = factory({ revision: 0, edits: 0 });
  let frame: ProgramsFrame | undefined;
  let seeded = false;
  let members = new Map<string, ProjectProgram>();
  const pending = new Map<string, IntentFlight<Pending>>();
  const createdEmpty = new Set<string>();
  const retiredBeforeReply = new Set<string>();
  const pathEditors = new Map<string, ProgramPathsEditor>();
  function hasPendingCreate(): boolean {
    for (const pair of pending.values()) {
      if (
        pair.flight.value.method === "programs.create" ||
        pair.queued?.value.method === "programs.create"
      ) return true;
    }
    return false;
  }
  function admitCreatedEmpty(id: string | undefined) {
    if (!id) return;
    if (retiredBeforeReply.delete(id)) return;
    createdEmpty.add(id);
  }
  function pruneRetiredBeforeReply() {
    if (!hasPendingCreate()) retiredBeforeReply.clear();
  }
  function pathTemplate(name: string): ProgramTemplate | undefined {
    return owner.containerSettings?.templates.find((template) =>
      template.name === name
    );
  }
  async function savePaths(
    target: PathEditorTarget,
    change: ContainerPathEdit,
  ): Promise<void> {
    if (!io) throw new Error("Programs are unavailable");
    const rpc = io.connection().rpc;
    if ("template" in target) {
      const template = pathTemplate(target.template);
      if (!template?.editable || !template.revision) {
        throw new Error(template?.editError ?? "Template is not editable");
      }
      await rpc.call("templates.paths.edit", {
        ...target,
        ...change,
        revision: template.revision,
      }, { presentation: "feature-owned" });
    } else {
      const result = await rpc.call("execution.paths.edit", {
        ...target,
        ...change,
      }, { presentation: "feature-owned" });
      await owner.settled(result.revision);
    }
  }
  let storage: ReturnType<typeof intentWriteThrough<Choice>> | undefined;
  let identity: string | undefined;
  const changed = () => clock.update((s) => s.edits++);
  const latest = () =>
    [...pending.values()].map((pair) => pair.queued ?? pair.flight);
  function remember() {
    storage?.save(pending);
  }
  function reportSaved(cause: unknown) {
    report?.(operationFailure(cause, {
      facts: {
        actionLabel: "Restoring program changes",
        target: { sidecarId },
      },
    }));
  }
  function restore() {
    if (!io || typeof document === "undefined") return;
    const connection = io.connection();
    const clientID = connection.requests.clientID;
    const key = JSON.stringify([
      connection.base.href,
      clientID,
      connection.principal,
    ]);
    if (key === identity) return;
    pending.clear();
    identity = key;
    storage = intentWriteThrough({
      scope: [connection.base.href, "programs"],
      clientID,
      principal: connection.principal,
      decode: decodeProgramChoice,
      check: connection.requests,
      identify: ({ method }) => ({ method }),
    });
    try {
      const journal = storage;
      journal.restore((key, pair) => {
        if (storage !== journal || pending.has(key)) return false;
        pending.set(key, pair);
        return true;
      }, () => {
        if (storage !== journal) return;
        try {
          remember();
        } catch (cause) {
          reportSaved(cause);
        }
        changed();
        pump();
      });
    } catch (cause) {
      reportSaved(cause);
    }
    changed();
  }
  function pump() {
    if (!io || !owner.ready) return;
    for (const [key, pair] of pending) {
      if (pair.flight.running) continue;
      pair.flight.running = true;
      queueMicrotask(() => void send(key, pair));
    }
  }
  async function send(key: string, pair: IntentFlight<Pending>) {
    if (!io || pending.get(key) !== pair) return;
    const flight = pair.flight;
    const { method, params } = flight.value;
    try {
      const result = await io.connection().rpc.call(
        method,
        params,
        admittedIntent(flight, remember),
      );
      if (pending.get(key) !== pair) return;
      const createdID = method === "programs.create" &&
          !(params as RpcParams<"programs.create">).projects?.length
        ? (result as RpcResult<"programs.create">).id
        : undefined;
      if (method === "programs.delete") {
        const deletedID = (params as RpcParams<"programs.delete">).id;
        createdEmpty.delete(deletedID);
        retiredBeforeReply.delete(deletedID);
      }
      const { projection } = result;
      if (projection?.order) io.order(projection.order);
      if (projection?.programs) {
        admitCreatedEmpty(createdID);
        // Retire the pending create and apply the server projection in one
        // reactive tick so the new heading never drops or duplicates.
        const advanced = advanceIntent(pending, key, pair, (_k, v) => v);
        if (advanced) {
          pruneRetiredBeforeReply();
          try {
            remember();
          } catch (cause) {
            reportSaved(cause);
          }
        }
        const beforeRev = clock.state.revision;
        owner.receive(projection.programs);
        if (advanced) {
          if (clock.state.revision === beforeRev) changed();
          pump();
        }
      } else {
        await owner.settled(result.revision);
        admitCreatedEmpty(createdID);
      }
      flight.done?.resolve(result);
    } catch (cause) {
      if (flight.done) flight.done.reject(cause);
      else reportSaved(cause);
    } finally {
      finish(key, pair);
    }
  }
  function finish(key: string, pair: IntentFlight<Pending>) {
    if (!advanceIntent(pending, key, pair, (_key, value) => value)) return;
    pruneRetiredBeforeReply();
    try {
      remember();
    } catch (cause) {
      reportSaved(cause);
    }
    changed();
    pump();
  }
  const waiters = new Set<{
    revision: number;
    resolve(): void;
    reject(error: Error): void;
  }>();
  function resetAuthority() {
    seeded = !!frame;
    clock.update((s) => s.revision = 0);
    for (const waiter of waiters) {
      waiter.reject(new Error("Programs connection changed"));
    }
    waiters.clear();
  }
  function reset() {
    seeded = false;
    frame = undefined;
    members.clear();
    createdEmpty.clear();
    retiredBeforeReply.clear();
    clock.update((s) => s.revision = 0);
    for (const waiter of waiters) {
      waiter.reject(new Error("Programs connection changed"));
    }
    waiters.clear();
  }
  const owner: ProgramsReplica = {
    pathsEditor(target) {
      const key = JSON.stringify(target);
      let editor = pathEditors.get(key);
      if (!editor) {
        editor = createProgramPathsEditor(
          factory,
          (change) => savePaths(target, change),
          JSON.stringify(["otk.container-path-draft.v1", sidecarId, target]),
        );
        pathEditors.set(key, editor);
      }
      return editor;
    },
    get ready() {
      return clock.state.revision > 0;
    },
    get hasData() {
      void clock.state.edits;
      return clock.state.revision > 0 || seeded;
    },
    get auto() {
      void clock.state.edits;
      return (clock.state.revision > 0 || seeded) && !!frame?.auto;
    },
    get containerSettings() {
      void clock.state.revision;
      void clock.state.edits;
      return frame?.containerSettings;
    },
    get programs(): ReadonlyArray<Readonly<ProgramsFrame["programs"][number]>> {
      void clock.state.revision;
      void clock.state.edits;
      return projectProgramChoices(frame?.programs ?? [], latest());
    },
    createdProgram(id) {
      void clock.state.edits;
      return createdEmpty.has(id);
    },
    retireCreatedProgram(id) {
      if (createdEmpty.delete(id)) {
        changed();
        return;
      }
      if (hasPendingCreate()) retiredBeforeReply.add(id);
    },
    unsettledProgram(id) {
      void clock.state.edits;
      return pending.has(`program:${id}`) || id.startsWith("pending:");
    },
    unsettledProject(id) {
      void clock.state.edits;
      return !!requestedMembership(latest(), id);
    },
    mutate<M extends ProgramCollectionMethod>(
      method: M,
      params: RpcParams<M>,
    ): Promise<RpcResult<M>> {
      if (!io) return Promise.reject(new Error("Programs are unavailable"));
      restore();
      const intent = io.connection().rpc.intent();
      const value = { method, params } as Choice;
      const key = programChoiceKey(value, intent.key);
      const previous = pending.get(key);
      if (
        method === "programs.delete" && previous?.flight.value.method === method
      ) {
        return (previous.flight.done ??= Promise.withResolvers())
          .promise as Promise<RpcResult<M>>;
      }
      const done = Promise.withResolvers<Result>();
      const queued = previous?.queued;
      try {
        publishIntent(pending, [[key, { value, intent, done }]], {
          admit: (_key, next) => next,
          remember,
          publish: changed,
          pump,
        });
        queued?.done?.reject(
          new Error("Another program change replaced this one"),
        );
      } catch (cause) {
        if (previous) pending.set(key, { flight: previous.flight, queued });
        else pending.delete(key);
        done.reject(cause);
      }
      return done.promise as Promise<RpcResult<M>>;
    },
    execution(scope) {
      void clock.state.revision;
      void clock.state.edits;
      return frame?.execution?.find((entry) =>
        entry.scope.kind === scope.kind && entry.scope.id === scope.id
      );
    },
    effective(projectID) {
      return this.execution({ kind: "project", id: projectID });
    },
    profiles() {
      void clock.state.revision;
      void clock.state.edits;
      return frame?.profiles ?? [];
    },
    overrides(scope) {
      void clock.state.revision;
      void clock.state.edits;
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
      void clock.state.edits;
      return requestedMembership(latest(), id)?.program ?? members.get(id);
    },
    snapshot() {
      return clock.state.revision > 0 ? frame : undefined;
    },
    seed(cached) {
      if (clock.state.revision > 0 || frame) return;
      seeded = true;
      frame = cached;
      members = new Map(
        Object.entries(cached.members).map(([project, { program, by }]) => [
          project,
          { id: program, by },
        ]),
      );
      clock.update((s) => s.edits++);
    },
    clearSeed() {
      if (clock.state.revision > 0) return;
      seeded = false;
      frame = undefined;
      members.clear();
      clock.update((s) => s.edits++);
    },
    receive(next: ServerFrame) {
      if (next.t === "welcome") resetAuthority();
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
      seeded = false;
      frame = next;
      const live = new Set(next.programs.map((program) => program.id));
      for (const id of createdEmpty) if (!live.has(id)) createdEmpty.delete(id);
      for (const id of retiredBeforeReply) {
        if (!live.has(id)) retiredBeforeReply.delete(id);
      }
      restore();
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
      pump();
    },
    settled(revision: number): Promise<void> {
      if (clock.state.revision >= revision) return Promise.resolve();
      return new Promise((resolve, reject) =>
        waiters.add({ revision, resolve, reject })
      );
    },
    stop: reset,
  };
  return owner;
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
