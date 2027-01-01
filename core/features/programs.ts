// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { basename } from "@std/path";
import {
  type ContainerDrainSummary,
  type ContainerPathEdit,
  containerPathFields,
  type DesiredExecution,
  type ExecutionConflict,
  type ExecutionOwner,
  type ExecutionPathEdit,
  type ExecutionProfile,
  type ExecutionScope,
  type ExecutionSetting,
  type ExecutionState,
  OperationFailure,
  OTHER_CONTAINER_PROGRAM,
  OTHER_PROGRAM_ID,
  type ProgramAssign,
  type ProgramContainer,
  type ProgramContainerAction,
  type ProgramContainerSettings,
  type ProgramCreate,
  type ProgramMembership,
  type ProgramMove,
  type ProgramsFrame,
  type ProjectMoveTarget,
  type TemplatePathEdit,
} from "@otk/protocol";
import type { ProgramStore, ProjectOrderStore, StoreWrite } from "@otk/store";
import type { ProgramContainerRuntime } from "./program-container-runtime.ts";
import type { ProjectIdentity } from "../index/project-identity.ts";
import {
  localExecution,
  localResultExecution,
  localWrite,
  metadataReceipt,
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import { object, text } from "../ws/params.ts";
import type { PlacementScope } from "../placement.ts";
import type { RpcRegistry } from "../ws/registry.ts";

const changed = metadataReceipt("program-changed", (value) => {
  if (value !== true) throw new TypeError("Invalid program change receipt");
  return true;
});
const editedTemplatePaths = metadataReceipt(
  "template-paths-edited",
  (value) => {
    const revision = object(value).revision;
    if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new TypeError("Invalid template revision");
    }
    return { revision };
  },
);
const created = metadataReceipt("program-created", (value) => {
  if (typeof value !== "string" || !value) {
    throw new TypeError("Invalid created program receipt");
  }
  return value;
});
const drainStarted = metadataReceipt("container-drain-started", (value) => {
  const row = object(value);
  const drainID = text(row, "drainID")!;
  const targetInstance = text(row, "targetInstance", true);
  return targetInstance === undefined
    ? { drainID }
    : { drainID, targetInstance };
});
const drainResumed = metadataReceipt("container-drain-resumed", (value) => {
  const row = object(value);
  return {
    drainID: text(row, "drainID")!,
    targetInstance: text(row, "targetInstance")!,
  };
});

export interface ContainerDrainPort {
  startUpgrade(
    sourceID: string,
    tx?: StoreWrite,
  ): { drainID: string; targetInstance?: string };
  startDrain(
    sourceID: string,
    targetID?: string,
    tx?: StoreWrite,
  ): { drainID: string; targetInstance: string };
  cancelDrain(instanceID: string): Promise<true>;
  summaryFor(instanceID: string): ContainerDrainSummary | undefined;
  hasLiveDrainForScope(scope: ExecutionScope): boolean;
  listen(listener: () => void): () => void;
}
const other: ExecutionScope = { kind: "other", id: OTHER_CONTAINER_PROGRAM };
const inherit: ExecutionSetting = { mode: "inherit" };
const executionKey = ({ kind, id }: { kind: string; id: string }): string =>
  `${kind}/${id}`;

function executionScope(value: unknown): ExecutionScope {
  const p = object(value);
  const id = text(p, "id")!;
  if (p.kind === "other" && id === other.id) return other;
  if (p.kind === "program" || p.kind === "project") return { kind: p.kind, id };
  throw new HarnessError("params", "Expected an execution scope");
}
function templateName(value: Record<string, unknown>): string {
  const template = text(value, "template")!;
  if (!template.trim() || /[\0\r\n/]/.test(template)) {
    throw new HarnessError("params", "Expected a template name");
  }
  return template;
}

function pathEdit(p: Record<string, unknown>): ContainerPathEdit {
  const field = containerPathFields.find((name) => name === p.field);
  if (!field) throw new HarnessError("params", "Choose a path list");
  const add = pathList(p.add);
  const remove = pathList(p.remove);
  if (!add?.length && !remove?.length) {
    throw new HarnessError("params", "Enter a path to change");
  }
  return { field, add, remove };
}

function pathList(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (
    !Array.isArray(value) || !value.every((path) => typeof path === "string")
  ) {
    throw new HarnessError("params", "Enter paths as text");
  }
  return value;
}

function executionPathEdit(p: Record<string, unknown>): ExecutionPathEdit {
  if (p.instance !== undefined && p.scope !== undefined) {
    throw new HarnessError("params", "Choose one container");
  }
  return {
    ...pathEdit(p),
    ...(p.instance === undefined
      ? { scope: executionScope(p.scope) }
      : { instance: text(p, "instance")! }),
  };
}

/** Other is the unassigned group, not a template shared by named programs. */
function resolveExecution(
  scope: ExecutionScope,
  member: string | null | undefined,
  read: (scope: ExecutionScope) => ExecutionSetting | undefined,
): DesiredExecution {
  const scopes: ExecutionScope[] = [scope];
  if (scope.kind === "project") {
    scopes.push(member ? { kind: "program", id: member } : other);
  }
  for (const source of scopes) {
    const setting = read(source);
    if (setting?.mode === "host") return { mode: "host", scope: source };
    if (setting?.mode === "container") return { ...setting, scope: source };
  }
  return { mode: "host" };
}
function moveTarget(
  params: Record<string, unknown>,
): ProjectMoveTarget | undefined {
  const before = text(params, "before", true),
    after = text(params, "after", true);
  if (
    before === "" || after === "" ||
    (before !== undefined && after !== undefined)
  ) {
    throw new HarnessError("params", "Expected one move target");
  }
  return before !== undefined
    ? { before }
    : after !== undefined
    ? { after }
    : undefined;
}

/** The chosen field wins; omitted membership is Other. */
export function effectiveProgram(
  chosen: string | undefined,
  auto: boolean,
  ownerProgram: () => string | undefined,
): ProgramMembership | undefined {
  if (chosen !== undefined) return { program: chosen, by: "user" };
  const program = auto ? ownerProgram() : undefined;
  return program === undefined ? undefined : { program, by: "auto" };
}

/** The optional field is the only override; the live owner is evidence. */
export function deriveProgram(
  project: { chosen?: string },
  evidence: () => string | undefined,
  settings: { auto: boolean; owners: ReadonlyMap<string, string> },
): ProgramMembership | undefined {
  return effectiveProgram(project.chosen, settings.auto, () => {
    const owner = evidence();
    return owner === undefined ? undefined : settings.owners.get(owner);
  });
}

/** The sole programs and membership owner. Orders and remote identity are inputs. */
export class ProjectPrograms {
  #frames = new Map<string, ProgramsFrame>();
  #groups = new Map<string, Map<string, string[]>>();
  #listeners = new Set<(user: string) => void>();
  #conflicts = new Set<(notice: ExecutionConflict) => void>();
  #drains?: ContainerDrainPort;
  #stopDrains?: () => void;
  readonly executionNotices = {
    listen: (listener: (notice: ExecutionConflict) => void): () => void => {
      this.#conflicts.add(listener);
      return () => this.#conflicts.delete(listener);
    },
  };
  #stops: (() => void)[];
  constructor(
    readonly store: ProgramStore,
    readonly order: ProjectOrderStore,
    readonly identity:
      & Pick<ProjectIdentity, "owner">
      & Partial<Pick<ProjectIdentity, "topology" | "listen">>,
    readonly runtime?: ProgramContainerRuntime,
    readonly counts: (
      id: string,
    ) => Pick<ExecutionProfile, "sessions" | "projectSessions"> = () => ({
      sessions: 0,
    }),
    readonly projectName: (
      user: string,
      directory: string,
    ) => string | undefined = () => undefined,
    readonly explicitHostSessions?: (
      projectFor: (directory: string) => string | undefined,
    ) => ReadonlyMap<string, number>,
  ) {
    this.#stops = [
      store.listen(({ user }) => this.#publish(user)),
      store.policies.listen(() => {
        this.#containerPolicy();
        for (const user of this.#frames.keys()) this.#publish(user);
      }),
      order.listen(({ user, removed }) => {
        this.#reconcile(user, removed);
      }),
    ];
    if (identity.listen) {
      this.#stops.push(identity.listen((directories) => {
        for (const user of this.#frames.keys()) {
          if (
            [...directories].some((directory) => order.alias(user, directory))
          ) {
            this.#reconcile(user);
          }
        }
      }));
    }
    if (runtime) {
      runtime.bindPaths(store.paths);
      this.#containerPolicy();
      this.#stops.push(runtime.listen(() => this.#publishAll()));
    }
  }
  #containerPolicy(): void {
    this.runtime?.policy((scope) =>
      resolveExecution(
        scope,
        undefined,
        (scope) => this.store.policies.execution(scope),
      )
    );
  }
  #publishAll(): void {
    for (const user of this.#frames.keys()) this.#publish(user);
  }

  inventoryChanged(): void {
    if (this.explicitHostSessions || this.runtime?.configured()) {
      this.#publishAll();
    }
  }
  #containerSettings(): ProgramContainerSettings | undefined {
    const runtime = this.runtime;
    if (!runtime) return undefined;
    const program = OTHER_CONTAINER_PROGRAM;
    const stored = this.store.container(program);
    const setting: ProgramContainer = {
      program,
      container: stored?.container ?? false,
      template: stored?.template ?? runtime.defaultTemplate,
    };
    const choice = runtime.templates.find(({ name }) =>
      name === setting.template
    );
    const error = !setting.container || (choice && !("error" in choice))
      ? undefined
      : choice
      ? `Container template "${setting.template}": ${choice.error}`
      : `Container template "${setting.template}" not found`;
    if (runtime.configured()) {
      const target = setting.container
        ? runtime.instanceFor({
          mode: "container",
          scope: other,
          template: setting.template,
        })
        : undefined;
      return {
        setting,
        restartRequired: false,
        livePlacement: true,
        templates: runtime.templates,
        controls: setting.container && !error,
        status: runtime.statusFor(target) ??
          (setting.container && !error ? "not-started" : undefined),
        error: target ? undefined : error,
      };
    }
    const restartRequired = setting.container
      ? setting.template !== runtime.activeTemplate
      : runtime.activeTemplate !== undefined;
    return {
      setting,
      restartRequired,
      templates: runtime.templates,
      ...(runtime.lifecycle ? { controls: true } : {}),
      status: runtime.activeTemplate
        ? runtime.status
        : error
        ? "error"
        : undefined,
      error,
    };
  }
  bindDrains(drains: ContainerDrainPort): void {
    this.#stopDrains?.();
    this.#drains = drains;
    this.#stopDrains = drains.listen(() => this.#publishAll());
    this.#publishAll();
  }
  close(): void {
    this.#stopDrains?.();
    this.#stopDrains = undefined;
    for (const stop of this.#stops) stop();
    this.#listeners.clear();
    this.#conflicts.clear();
  }
  listen(listener: (user: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  frame(user: string): ProgramsFrame {
    return this.#frames.get(user) ?? this.#publish(user);
  }
  groups(user: string): ReadonlyMap<string, readonly string[]> {
    this.frame(user);
    return this.#groups.get(user)!;
  }
  identityChanged(user: string): void {
    this.#reconcile(user);
  }
  placementScope(user: string, input: PlacementScope): ExecutionScope {
    const root = this.identity.topology?.(input.directory)?.canonicalRoot;
    const id = this.order.alias(user, input.directory) ??
      (root && this.order.alias(user, root)) ??
      (input.projectID && this.order.root(user, input.projectID)
        ? input.projectID
        : undefined);
    return id ? { kind: "project", id } : other;
  }
  programForDirectory(user: string, directory: string): string | undefined {
    const scope = this.placementScope(user, { directory });
    return scope.kind === "project"
      ? this.frame(user).members[scope.id]?.program
      : undefined;
  }
  desiredExecution(user: string, input: PlacementScope): DesiredExecution {
    const scope = this.placementScope(user, input);
    return resolveExecution(
      scope,
      scope.kind === "project"
        ? this.frame(user).members[scope.id]?.program
        : null,
      (key) => this.store.policies.execution(key),
    );
  }
  placementOwner(
    user: string,
    input: PlacementScope,
  ): ExecutionOwner | undefined {
    const scope = this.placementScope(user, input);
    const entry = this.frame(user).execution?.find((row) =>
      executionKey(row.scope) === executionKey(scope)
    );
    // An undiscovered checkout follows Other, it does not explicitly set it.
    return scope.kind === "project" ? entry?.targetOwner : {
      kind: entry?.desired.mode === "container"
        ? "container-default"
        : "host-default",
      source: entry?.desired.scope
        ? "From Other (default)"
        : "Built-in default",
    };
  }
  mergeExecution(
    user: string,
    retired: string,
    survivor: string,
    tx: StoreWrite,
  ): void {
    const scope = { kind: "project", id: retired } as const;
    const droppedPaths = this.store.paths.list({ scope });
    const keptPaths = this.store.paths.list({
      scope: { kind: "project", id: survivor },
    });
    this.store.paths.replace({ scope }, [], tx);
    const discardedChoice = this.store.policies.execution(scope);
    const pathsConflict = !!droppedPaths.length &&
      JSON.stringify(droppedPaths) !== JSON.stringify(keptPaths);
    if (!discardedChoice && !pathsConflict) return;
    const discarded = discardedChoice ?? inherit;
    const kept =
      this.store.policies.execution({ kind: "project", id: survivor }) ??
        inherit;
    this.store.policies.setExecution(scope, inherit, tx);
    if (
      !pathsConflict && discarded.mode === kept.mode &&
      (discarded.mode !== "container" ||
        kept.mode === "container" && discarded.template === kept.template)
    ) return;
    const notice: ExecutionConflict = {
      t: "execution.conflict",
      survivor,
      retired,
      directory: this.order.root(user, survivor)!,
      survivorName: this.frame(user).execution?.find(({ scope: s }) =>
        s.kind === "project" && s.id === survivor
      )?.label,
      retiredName: this.frame(user).execution?.find(({ scope: s }) =>
        s.kind === "project" && s.id === retired
      )?.label,
      kept,
      discarded,
      ...(pathsConflict ? { pathsConflict: true as const } : {}),
    };
    this.store.db.afterCommit(tx, () => {
      for (const listener of this.#conflicts) listener(notice);
    });
  }
  #reconcile(user: string, removed: readonly string[] = []): void {
    const missing = this.#missingOwners(user);
    if (removed.length || missing.length) {
      this.store.db.write((tx) => {
        if (removed.length) this.store.forget(user, removed, tx);
        for (const owner of missing) this.store.ensureAuto(user, owner, tx);
      });
    }
    this.#publish(user);
  }
  #missingOwners(user: string): string[] {
    if (!this.store.auto(user)) return [];
    const known = new Set(this.store.list(user).map((p) => p.owner));
    const chosen = this.store.members(user);
    const missing = new Set<string>();
    for (const { id, root } of this.order.list(user)) {
      if (chosen.has(id)) continue;
      const owner = this.identity.owner(root);
      if (owner && !known.has(owner)) missing.add(owner);
    }
    return [...missing];
  }
  #publish(user: string): ProgramsFrame {
    const before = this.#frames.get(user);
    const auto = this.store.auto(user);
    const rows = this.store.list(user).filter((p) => !p.dismissed);
    const automatic = new Map(
      rows.flatMap((p) => p.owner ? [[p.owner, p.id]] : []),
    );
    const chosen = this.store.members(user);
    const used = new Set<string>();
    const members: ProgramsFrame["members"] = Object.create(null);
    const projects = this.order.list(user).sort((a, b) =>
      a.id.localeCompare(b.id)
    );
    for (const { id, root } of projects) {
      const member = deriveProgram(
        { chosen: chosen.get(id) },
        () => this.identity.owner(root),
        { auto, owners: automatic },
      );
      if (member) {
        members[id] = member;
        used.add(member.program);
      }
    }
    const programs: ProgramsFrame["programs"] = rows.filter((p) =>
      !p.owner || used.has(p.id)
    ).map((p) => ({
      id: p.id,
      name: (p.name ?? p.owner)!,
      named: p.name !== null,
      ...(p.owner
        ? { origin: "auto" as const, owner: p.owner }
        : { origin: "user" as const }),
    }));
    const containerSettings = this.#containerSettings();
    const settings = new Map(
      this.store.policies.listExecution().map((
        { scope, setting },
      ) => [executionKey(scope), setting]),
    );
    const names = new Map(
      rows.map((row) => [row.id, (row.name ?? row.owner)!]),
    );
    const roots = new Map(projects.map(({ id, root }) => [id, root]));
    const aliases = new Map(
      projects.flatMap(({ id, directories }) =>
        directories.map((directory) => [directory, id] as const)
      ),
    );
    const hosts = this.explicitHostSessions?.((directory) =>
      aliases.get(directory)
    );
    const label = (scope: ExecutionScope): string => {
      if (scope.kind === "other") return "Other";
      if (scope.kind === "program") {
        return names.get(scope.id) ?? "Former program";
      }
      const directory = roots.get(scope.id);
      return directory
        ? this.projectName(user, directory) || basename(directory) || directory
        : "Former project";
    };
    const read = (scope: ExecutionScope) => settings.get(executionKey(scope));
    const execution = [
      other,
      ...rows.map(({ id }): ExecutionScope => ({ kind: "program", id })),
      ...projects.map(({ id }): ExecutionScope => ({ kind: "project", id })),
    ].map((scope): ExecutionState => {
      const program = scope.kind === "project"
        ? members[scope.id]?.program
        : undefined;
      const parentScope: ExecutionScope | undefined = scope.kind === "project"
        ? program ? { kind: "program", id: program } : other
        : undefined;
      const setting = read(scope) ?? inherit;
      const desired = resolveExecution(scope, program, read);
      const custom = setting.mode !== "inherit";
      const targetKind = `${desired.mode}-${
        custom ? "custom" : "default"
      }` as const;
      const parentLabel = parentScope &&
        (parentScope.kind === "program"
          ? `program ${label(parentScope)}`
          : label(parentScope));
      const parentTarget = parentScope &&
        resolveExecution(parentScope, null, read);
      const source = custom
        ? parentLabel
          ? `Set in this project (custom; ${parentLabel} runs ${
            parentTarget?.mode === "container" ? "in a container" : "on Host"
          })`
          : `Set in ${label(scope)} (custom)`
        : parentLabel
        ? `From ${parentLabel} (default)`
        : "Built-in default";
      return {
        scope,
        setting,
        desired,
        targetKind,
        targetOwner: { kind: targetKind, source },
        explicitHostSessions: scope.kind === "project" && hosts
          ? hosts.get(scope.id) ?? 0
          : undefined,
        parentScope,
        label: label(scope),
        directory: roots.get(scope.id),
      };
    });
    const profiles = this.runtime?.configured()
      ? this.runtime.profiles(
        execution.flatMap(({ setting, desired }) =>
          setting.mode === "container" && desired.mode === "container"
            ? [desired]
            : []
        ),
        label,
        this.counts,
        this.#drains ? (id) => this.#drains!.summaryFor(id) : undefined,
      )
      : undefined;
    const places = profiles && this.runtime?.places(profiles);
    const selectedProfiles = new Map(
      profiles?.flatMap((profile) =>
        profile.scopes.map((scope) =>
          [executionKey(scope), profile.key] as const
        )
      ),
    );
    for (const state of execution) {
      if (state.desired.mode === "container") {
        state.targetProfile = selectedProfiles.get(
          executionKey(state.desired.scope),
        );
      }
    }
    const changed = !before || auto !== before.auto ||
      JSON.stringify(containerSettings) !==
        JSON.stringify(before.containerSettings) ||
      JSON.stringify(programs) !== JSON.stringify(before.programs) ||
      JSON.stringify(members) !== JSON.stringify(before.members) ||
      JSON.stringify(execution) !== JSON.stringify(before.execution) ||
      JSON.stringify(profiles) !== JSON.stringify(before.profiles) ||
      JSON.stringify(places) !== JSON.stringify(before.places);
    const frame: ProgramsFrame = changed
      ? {
        t: "programs",
        revision: (before?.revision ?? 0) + 1,
        auto,
        programs,
        members,
        execution,
        ...(profiles ? { profiles } : {}),
        ...(places ? { places } : {}),
        ...(containerSettings ? { containerSettings } : {}),
      }
      : before;
    const groups = new Map(programs.map(({ id }) => [id, [] as string[]]));
    if (groups.size) {
      groups.set(OTHER_PROGRAM_ID, []);
      for (const { id, root } of projects) {
        groups.get(members[id]?.program ?? OTHER_PROGRAM_ID)!.push(root);
      }
    }
    const oldGroups = this.#groups.get(user);
    this.#frames.set(user, frame);
    this.#groups.set(user, groups);
    if (
      changed ||
      JSON.stringify([...oldGroups ?? []]) !== JSON.stringify([...groups])
    ) {
      for (const listener of this.#listeners) listener(user);
    }
    return frame;
  }
  #projectIDs(user: string, ids: readonly string[]): void {
    if (!ids.length) return;
    const known = new Set(this.order.list(user).map(({ id }) => id));
    if (ids.some((id) => !known.has(id))) throw new Error("Unknown project");
  }
  create(user: string, params: ProgramCreate, tx?: StoreWrite): string {
    return this.store.db.write((scope) => {
      this.#projectIDs(user, params.projects ?? []);
      const id = this.store.create(user, params.name, scope);
      for (const project of params.projects ?? []) {
        this.store.assign(user, project, id, scope);
      }
      return id;
    }, tx);
  }
  rename(user: string, id: string, name: string, tx?: StoreWrite): void {
    this.store.rename(user, id, name, tx);
  }
  delete(user: string, id: string, tx?: StoreWrite): void {
    this.store.db.write((scope) => {
      const row = this.store.list(user).find((p) =>
        p.id === id && !p.dismissed
      );
      if (!row) throw new Error("Unknown program");
      if (row.owner) this.store.dismiss(user, id, scope);
      else this.store.remove(user, id, scope);
      for (const owner of this.#missingOwners(user)) {
        this.store.ensureAuto(user, owner, scope);
      }
    }, tx);
  }
  move(
    user: string,
    id: string,
    target: ProjectMoveTarget,
    tx?: StoreWrite,
  ): void {
    this.store.move(user, id, target, tx);
  }
  assign(user: string, params: ProgramAssign, tx?: StoreWrite): void {
    this.store.db.write((scope) => {
      this.#projectIDs(user, [params.project]);
      if (params.program === null) this.unassign(user, params.project, scope);
      else this.store.assign(user, params.project, params.program, scope);
      if ("before" in params && params.before !== undefined) {
        this.order.move(user, params.project, { before: params.before }, scope);
      }
      if ("after" in params && params.after !== undefined) {
        this.order.move(user, params.project, { after: params.after }, scope);
      }
    }, tx);
  }
  unassign(user: string, project: string, tx?: StoreWrite): void {
    this.store.db.write((scope) => {
      this.store.unassign(user, project, scope);
      for (const owner of this.#missingOwners(user)) {
        this.store.ensureAuto(user, owner, scope);
      }
    }, tx);
  }
  setAuto(user: string, value: boolean, tx?: StoreWrite): void {
    this.store.db.write((scope) => {
      this.store.setAuto(user, value, scope);
      for (const owner of this.#missingOwners(user)) {
        this.store.ensureAuto(user, owner, scope);
      }
    }, tx);
  }

  register(
    rpc: RpcRegistry,
    user: () => string,
    orderRevision: () => number,
    orderFrame?: () => import("@otk/protocol").ProjectOrderFrame,
  ): void {
    const saved = () => ({ revision: this.frame(user()).revision });
    const projected = () => {
      const programs = this.frame(user());
      return { revision: programs.revision, projection: { programs } };
    };
    const assigned = () => {
      const result = projected();
      const order = orderFrame?.();
      return {
        ...result,
        orderRevision: order?.revision ?? orderRevision(),
        projection: { ...result.projection, order },
      };
    };
    const scope = () => ({ resource: "programs" });
    const createdResult = (id: string) => ({ id, ...projected() });
    const requireScope = (owner: string, target: ExecutionScope) => {
      if (
        target.kind === "program" && !this.store.hasActive(owner, target.id)
      ) {
        throw new HarnessError("params", "Unknown program");
      }
      if (target.kind === "project" && !this.order.root(owner, target.id)) {
        throw new HarnessError("params", "Unknown project");
      }
    };
    const saveExecution = (
      target: ExecutionScope,
      setting: ExecutionSetting,
      tx: StoreWrite,
    ) => {
      requireScope(user(), target);
      if (this.#drains?.hasLiveDrainForScope(target)) {
        throw new OperationFailure(
          "rejected",
          "container-draining",
          undefined,
          {
            reason:
              "Cannot change container template while an upgrade or drain is active for this scope.",
          },
        );
      }
      this.store.policies.setExecution(target, setting, tx);
      return true as const;
    };
    rpc.register("execution.get", {
      execution: readExecution(scope),
      params: (p) => executionScope(p.scope),
      handler: (_, target) => {
        const owner = user();
        requireScope(owner, target);
        return this.frame(owner).execution!.find((row) =>
          executionKey(row.scope) === executionKey(target)
        )!;
      },
    });
    rpc.register("execution.set", {
      execution: localResultExecution(scope, changed, saved),
      params: (p) => {
        const target = executionScope(p.scope);
        let setting: ExecutionSetting;
        if (p.mode === "inherit") setting = inherit;
        else if (p.mode === "host") {
          setting = p.template === undefined
            ? { mode: "host" }
            : { mode: "host", template: templateName(p) };
        } else if (p.mode === "container") {
          setting = { mode: "container", template: templateName(p) };
        } else {throw new HarnessError(
            "params",
            "Expected inherit, host or container",
          );}
        return { target, setting };
      },
      handler: (ctx, { target, setting }) => {
        localWrite(ctx, (tx) => saveExecution(target, setting, tx), changed);
        return saved();
      },
    });
    rpc.register("programs.create", {
      execution: localResultExecution(scope, created, createdResult),
      params(p): ProgramCreate {
        const { projects } = p;
        if (
          projects !== undefined && (!Array.isArray(projects) ||
            projects.some((id) => typeof id !== "string" || !id) ||
            new Set(projects).size !== projects.length)
        ) {
          throw new HarnessError("params", "Expected unique project IDs");
        }
        return { name: text(p, "name")!, projects };
      },
      handler: (ctx, p) =>
        createdResult(
          localWrite(ctx, (tx) => this.create(user(), p, tx), created),
        ),
    });
    rpc.register("programs.rename", {
      execution: localResultExecution(scope, changed, projected),
      params: (p) => ({ id: text(p, "id")!, name: text(p, "name")! }),
      handler: (ctx, p) => {
        localWrite(ctx, (tx) => {
          this.rename(user(), p.id, p.name, tx);
          return true as const;
        }, changed);
        return projected();
      },
    });
    rpc.register("programs.delete", {
      execution: localResultExecution(scope, changed, projected),
      params: (p) => text(p, "id")!,
      handler: (ctx, id) => {
        localWrite(ctx, (tx) => {
          this.delete(user(), id, tx);
          return true as const;
        }, changed);
        return projected();
      },
    });
    rpc.register("programs.move", {
      execution: localResultExecution(scope, changed, projected),
      params(p): ProgramMove {
        const target = moveTarget(p);
        if (!target) {
          throw new HarnessError("params", "Expected one program move target");
        }
        return { id: text(p, "id")!, ...target };
      },
      handler: (ctx, p) => {
        localWrite(ctx, (tx) => {
          this.move(user(), p.id, p, tx);
          return true as const;
        }, changed);
        return projected();
      },
    });
    rpc.register("programs.assign", {
      execution: localResultExecution(scope, changed, assigned),
      params: (p): ProgramAssign => ({
        project: text(p, "project")!,
        program: p.program === null ? null : text(p, "program")!,
        ...moveTarget(p),
      }),
      handler: (ctx, p) => {
        localWrite(ctx, (tx) => {
          this.assign(user(), p, tx);
          return true as const;
        }, changed);
        return assigned();
      },
    });
    rpc.register("programs.auto", {
      execution: localResultExecution(scope, changed, saved),
      params(p) {
        if (typeof p.value !== "boolean") {
          throw new HarnessError("params", "Expected a boolean value");
        }
        return p.value;
      },
      handler: (ctx, value) => {
        localWrite(ctx, (tx) => {
          this.setAuto(user(), value, tx);
          return true as const;
        }, changed);
        return saved();
      },
    });
    if (!this.runtime) return;
    const pathRuntime = this.runtime;
    const thisStore = this.store;
    if (pathRuntime.pathPort) {
      rpc.register("templates.paths.edit", {
        execution: nativeExecution(scope, editedTemplatePaths),
        params(p): TemplatePathEdit {
          return {
            ...pathEdit(p),
            template: templateName(p),
            revision: text(p, "revision")!,
          };
        },
        handler: (ctx, edit) =>
          nativeEffect(
            ctx,
            () =>
              pathRuntime.serializePathWrite(() =>
                pathRuntime.editTemplatePaths(edit)
              ),
            editedTemplatePaths,
            "external",
          ),
      });
      rpc.register("execution.paths.edit", {
        execution: localResultExecution(scope, changed, saved),
        params: executionPathEdit,
        async handler(ctx, edit) {
          const pending = pathRuntime.serializePathWrite(() =>
            pathRuntime.editExecutionPaths(edit, (target, values) => {
              if ("scope" in target) {
                requireScope(user(), target.scope as ExecutionScope);
              }
              localWrite(ctx, (tx) => {
                thisStore.paths.replace(target, values, tx);
                return true as const;
              }, changed);
            })
          );
          await (ctx.execution?.wait?.(pending) ?? pending);
          return saved();
        },
      });
    }
    rpc.register("programs.container", {
      execution: localResultExecution(scope, changed, saved),
      params(p): ProgramContainer {
        if (
          p.program !== OTHER_CONTAINER_PROGRAM ||
          typeof p.container !== "boolean"
        ) {
          throw new HarnessError(
            "params",
            "Expected Other's container setting and template name",
          );
        }
        return {
          program: p.program,
          container: p.container,
          template: templateName(p),
        };
      },
      handler: (ctx, setting) => {
        localWrite(ctx, (tx) =>
          saveExecution(other, {
            mode: setting.container ? "container" : "host",
            template: setting.template,
          }, tx), changed);
        return saved();
      },
    });
    const lifecycle = this.runtime.lifecycle;
    if (this.runtime.configured()) {
      const runtime = this.runtime;
      rpc.register("programs.container.applyTemplate", {
        execution: nativeExecution((instance: string) => ({
          resource: `container:${JSON.stringify({ instance })}`,
        }), changed),
        params: (p) => text(p, "instance")!,
        handler: (ctx, instance) =>
          nativeEffect(
            ctx,
            async function applyTemplate() {
              await runtime.applyInstanceTemplate(instance);
              return true as const;
            },
            changed,
            "external",
          ),
      });
      const requireDrains = (): ContainerDrainPort => {
        if (!this.#drains) {
          throw new OperationFailure(
            "rejected",
            "drain-unavailable",
            undefined,
            { reason: "Container draining is not configured." },
          );
        }
        return this.#drains;
      };
      rpc.register("programs.container.upgrade", {
        execution: localExecution(
          (p: { instance: string }) => ({
            resource: `container:${JSON.stringify({ instance: p.instance })}`,
          }),
          drainStarted,
        ),
        params: (p) => ({ instance: text(p, "instance")! }),
        handler: (ctx, p) =>
          localWrite(
            ctx,
            (tx) => requireDrains().startUpgrade(p.instance, tx),
            drainStarted,
          ),
      });
      rpc.register("programs.container.drain", {
        execution: localExecution(
          (p: { instance: string; target?: string }) => ({
            resource: `container:${JSON.stringify({ instance: p.instance })}`,
          }),
          drainResumed,
        ),
        params: (p) => ({
          instance: text(p, "instance")!,
          ...(p.target === undefined ? {} : { target: text(p, "target")! }),
        }),
        handler: (ctx, p) =>
          localWrite(
            ctx,
            (tx) => requireDrains().startDrain(p.instance, p.target, tx),
            drainResumed,
          ),
      });
      rpc.register("programs.container.cancelDrain", {
        execution: nativeExecution(
          (p: { instance: string }) => ({
            resource: `container:${JSON.stringify({ instance: p.instance })}`,
          }),
          changed,
        ),
        params: (p) => ({ instance: text(p, "instance")! }),
        handler: (ctx, p) =>
          nativeEffect(
            ctx,
            () => requireDrains().cancelDrain(p.instance),
            changed,
            "external",
          ),
      });
    }
    if (lifecycle || this.runtime.configured()) {
      const runtime = this.runtime;
      for (const action of ["start", "stop"] as const) {
        rpc.register(`programs.container.${action}`, {
          execution: nativeExecution(
            (p: ProgramContainerAction) => ({
              resource: `container:${JSON.stringify(p)}`,
            }),
            changed,
          ),
          params(p): ProgramContainerAction {
            if (
              runtime.configured() && p.instance !== undefined &&
              p.scope === undefined && p.program === undefined
            ) {
              return { instance: text(p, "instance")! };
            }
            if (
              runtime.configured() && p.scope !== undefined &&
              p.instance === undefined && p.program === undefined
            ) {
              return { scope: executionScope(p.scope) };
            }
            if (p.program !== OTHER_CONTAINER_PROGRAM) {
              throw new HarnessError("params", "Expected Other's container");
            }
            return { program: p.program };
          },
          handler: (ctx, p) =>
            nativeEffect(
              ctx,
              async () => {
                if (!runtime.configured()) {
                  if (action === "start") await lifecycle!.startContainer();
                  else await lifecycle!.stopContainer();
                  return true as const;
                }
                const scope = "scope" in p ? p.scope : other;
                const desired = this.store.policies.execution(scope);
                const target = "instance" in p
                  ? p.instance
                  : desired?.mode === "container"
                  ? { ...desired, scope }
                  : undefined;
                if (!target) {
                  throw new HarnessError(
                    "params",
                    "This scope does not select a container",
                  );
                }
                if (action === "start") {
                  const result = runtime.start(target);
                  await (ctx.execution?.wait?.(result) ?? result);
                } else {
                  const id = typeof target === "string"
                    ? target
                    : runtime.instanceFor(target);
                  if (!id) {
                    throw new HarnessError(
                      "params",
                      "This container has not started",
                    );
                  }
                  await runtime.stopInstance(id);
                }
                return true as const;
              },
              changed,
              "external",
            ),
        });
      }
    }
  }
}
