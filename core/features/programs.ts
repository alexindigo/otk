// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { basename } from "@std/path";
import {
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
import {
  type Checkouts,
  type OtkDb,
  ProgramStore,
  type ProjectOrderStore,
  type Requests,
  type SigningStore,
  type StoreWrite,
  type WriterRegistry,
} from "@otk/store";
import type { ProgramContainerRuntime } from "./program-container-runtime.ts";
import type { ProjectIdentity } from "../index/project-identity.ts";
import {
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
import { acknowledgedExecution } from "../storage/program-acks.ts";
import {
  programChangedReceipt as changed,
  type ProgramChanges,
  programCommandCompletion,
  type ProgramCompletionCommands,
  programCreatedReceipt as created,
  type ProgramMaintenanceCommands,
  type ProgramOwnerEvidence,
} from "../storage/program-commands.ts";
import type { ProjectOrderAdmission } from "./project-order-admission.ts";

type ProgramMaintenance = (
  command: {
    [K in keyof ProgramMaintenanceCommands]: {
      name: K;
      input: ProgramMaintenanceCommands[K]["input"];
    };
  }[keyof ProgramMaintenanceCommands],
) => Promise<unknown>;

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
  readonly executionNotices = {
    listen: (listener: (notice: ExecutionConflict) => void): () => void => {
      this.#conflicts.add(listener);
      return () => this.#conflicts.delete(listener);
    },
  };
  #stops: (() => void)[];
  constructor(
    readonly store: ProgramStore,
    readonly order: Pick<
      ProjectOrderStore,
      "alias" | "list" | "listen" | "move" | "root"
    >,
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
    readonly maintenance?: ProgramMaintenance,
  ) {
    this.#stops = [
      store.listen(({ user }) => this.#publish(user)),
      store.policies.listen(() => {
        this.#containerPolicy();
        for (const user of this.#frames.keys()) this.#publish(user);
      }),
    ];
    // Durable composition joins rank and identity at their publication edge.
    // Neither listener may start another write while applying a writer ack.
    if (!maintenance) {
      this.#stops.push(order.listen(({ user, removed }) => {
        this.#reconcileDirect(user, removed);
      }));
    }
    if (!maintenance && identity.listen) {
      this.#stops.push(identity.listen((directories) => {
        for (const user of this.#frames.keys()) {
          if (
            [...directories].some((directory) => order.alias(user, directory))
          ) {
            this.#reconcileDirect(user);
          }
        }
      }));
    }
    if (runtime) {
      runtime.bindPaths({
        list(target) {
          return store.paths.list(target);
        },
        async materialize(scope, instance, values) {
          if (maintenance) {
            await maintenance({
              name: "programs.paths.materialize",
              input: { scope, instance, values },
            });
          } else store.paths.materialize(scope, instance, values);
        },
      });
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
  close(): void {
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
  identityChanged(user: string): void | Promise<void> {
    if (!this.maintenance) return this.#reconcileDirect(user);
    return this.maintenance({
      name: "programs.reconcile",
      input: { user, removed: [], owners: this.#ownerEvidence(user) },
    }).then(() => undefined);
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
    const conflict = mergeProjectExecutionPolicy(
      this.store,
      retired,
      survivor,
      tx,
    );
    if (!conflict) return;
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
      ...conflict,
    };
    this.store.db.afterCommit(tx, () => {
      for (const listener of this.#conflicts) listener(notice);
    });
  }
  #reconcileDirect(user: string, removed: readonly string[] = []): void {
    const missing = missingProgramOwners(
      this.store,
      this.order,
      user,
      () => this.#ownerEvidence(user),
    );
    if (removed.length || missing.length) {
      this.store.db.write((tx) => {
        if (removed.length) this.store.forget(user, removed, tx);
        for (const owner of missing) this.store.ensureAuto(user, owner, tx);
      });
    }
    this.#publish(user);
  }
  #ownerEvidence(user: string): ProgramOwnerEvidence {
    return this.order.list(user).flatMap(({ root }) => {
      const owner = this.identity.owner(root);
      const repository = this.identity.topology?.(root)?.canonicalRoot ?? root;
      return owner ? [{ root, repository, owner }] : [];
    });
  }
  #ensureOwners(user: string, tx: StoreWrite): void {
    ensureProgramOwners(
      this.store,
      this.order,
      user,
      () => this.#ownerEvidence(user),
      tx,
    );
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
      )
      : undefined;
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
      JSON.stringify(profiles) !== JSON.stringify(before.profiles);
    const frame: ProgramsFrame = changed
      ? {
        t: "programs",
        revision: (before?.revision ?? 0) + 1,
        auto,
        programs,
        members,
        execution,
        ...(profiles ? { profiles } : {}),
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
  create(user: string, params: ProgramCreate, tx?: StoreWrite): string {
    return this.store.db.write(
      (scope) => createProgram(this.store, this.order, user, params, scope),
      tx,
    );
  }
  rename(user: string, id: string, name: string, tx?: StoreWrite): void {
    this.store.rename(user, id, name, tx);
  }
  delete(user: string, id: string, tx?: StoreWrite): void {
    this.store.db.write((scope) => {
      deleteProgram(this.store, user, id, scope);
      this.#ensureOwners(user, scope);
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
    this.store.db.write(
      (scope) =>
        assignProgram(
          this.store,
          this.order,
          user,
          params,
          () => this.#ensureOwners(user, scope),
          scope,
        ),
      tx,
    );
  }
  unassign(
    user: string,
    project: string,
    tx?: StoreWrite,
  ): void | Promise<void> {
    if (this.maintenance) {
      if (tx) throw new Error("Program unassign cannot borrow a serving write");
      return this.maintenance({
        name: "programs.unassign",
        input: { user, project, owners: this.#ownerEvidence(user) },
      }).then(() => undefined);
    }
    this.store.db.write((scope) => {
      this.store.unassign(user, project, scope);
      this.#ensureOwners(user, scope);
    }, tx);
  }
  setAuto(user: string, value: boolean, tx?: StoreWrite): void {
    this.store.db.write((scope) => {
      this.store.setAuto(user, value, scope);
      this.#ensureOwners(user, scope);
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
    const requireScope = (
      owner: string,
      target: Pick<ExecutionScope, "kind" | "id">,
    ) => requireExecutionScope(this.store, this.order, owner, target);
    const saveExecution = (
      target: ExecutionScope,
      setting: ExecutionSetting,
      tx: StoreWrite,
    ) => {
      requireScope(user(), target);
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
      execution: {
        ...localResultExecution(scope, changed, saved),
        durable: "execution.set",
      },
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
      handler: async (ctx, { target, setting }) => {
        if (ctx.execution?.localCommand) {
          await acknowledgedExecution(ctx.execution.localCommand({
            name: "execution.set",
            input: { target, setting },
          }));
        } else {localWrite(ctx, (tx) =>
            saveExecution(target, setting, tx), changed);}
        return saved();
      },
    });
    rpc.register("programs.create", {
      execution: {
        ...localResultExecution(scope, created, createdResult),
        durable: "programs.create",
      },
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
      handler: async (ctx, p) =>
        createdResult(
          ctx.execution?.localCommand
            ? (await ctx.execution.localCommand({
              name: "programs.create",
              input: { name: p.name, projects: p.projects && [...p.projects] },
            })).value
            : localWrite(ctx, (tx) => this.create(user(), p, tx), created),
        ),
    });
    rpc.register("programs.rename", {
      execution: {
        ...localResultExecution(scope, changed, projected),
        durable: "programs.rename",
      },
      params: (p) => ({ id: text(p, "id")!, name: text(p, "name")! }),
      handler: async (ctx, p) => {
        if (ctx.execution?.localCommand) {
          await ctx.execution.localCommand({
            name: "programs.rename",
            input: p,
          });
        } else {localWrite(ctx, (tx) => {
            this.rename(user(), p.id, p.name, tx);
            return true as const;
          }, changed);}
        return projected();
      },
    });
    rpc.register("programs.delete", {
      execution: {
        ...localResultExecution(scope, changed, projected),
        durable: "programs.delete",
      },
      params: (p) => text(p, "id")!,
      handler: async (ctx, id) => {
        if (ctx.execution?.localCommand) {
          await ctx.execution.localCommand({
            name: "programs.delete",
            input: { id, owners: this.#ownerEvidence(user()) },
          });
        } else {localWrite(ctx, (tx) => {
            this.delete(user(), id, tx);
            return true as const;
          }, changed);}
        return projected();
      },
    });
    rpc.register("programs.move", {
      execution: {
        ...localResultExecution(scope, changed, projected),
        durable: "programs.move",
      },
      params(p): ProgramMove {
        const target = moveTarget(p);
        if (!target) {
          throw new HarnessError("params", "Expected one program move target");
        }
        return { id: text(p, "id")!, ...target };
      },
      handler: async (ctx, p) => {
        if (ctx.execution?.localCommand) {
          const target = "before" in p
            ? { before: p.before }
            : { after: p.after };
          await ctx.execution.localCommand({
            name: "programs.move",
            input: { id: p.id, target },
          });
        } else {localWrite(ctx, (tx) => {
            this.move(user(), p.id, p, tx);
            return true as const;
          }, changed);}
        return projected();
      },
    });
    rpc.register("programs.assign", {
      execution: {
        ...localResultExecution(scope, changed, assigned),
        durable: "programs.assign",
      },
      params: (p): ProgramAssign => ({
        project: text(p, "project")!,
        program: p.program === null ? null : text(p, "program")!,
        ...moveTarget(p),
      }),
      handler: async (ctx, p) => {
        if (ctx.execution?.localCommand) {
          await ctx.execution.localCommand({
            name: "programs.assign",
            input: {
              ...p,
              owners: p.program === null ? this.#ownerEvidence(user()) : [],
            },
          });
        } else {localWrite(ctx, (tx) => {
            this.assign(user(), p, tx);
            return true as const;
          }, changed);}
        return assigned();
      },
    });
    rpc.register("programs.auto", {
      execution: {
        ...localResultExecution(scope, changed, saved),
        durable: "programs.auto",
      },
      params(p) {
        if (typeof p.value !== "boolean") {
          throw new HarnessError("params", "Expected a boolean value");
        }
        return p.value;
      },
      handler: async (ctx, value) => {
        if (ctx.execution?.localCommand) {
          await ctx.execution.localCommand({
            name: "programs.auto",
            input: { value, owners: value ? this.#ownerEvidence(user()) : [] },
          });
        } else {localWrite(ctx, (tx) => {
            this.setAuto(user(), value, tx);
            return true as const;
          }, changed);}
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
        execution: {
          ...localResultExecution(scope, changed, saved),
          durable: "execution.paths.edit",
        },
        params: executionPathEdit,
        async handler(ctx, edit) {
          const pending = pathRuntime.serializePathWrite(() =>
            pathRuntime.editExecutionPaths(
              edit,
              async function commitPaths(target, values) {
                if (ctx.execution?.localCommand) {
                  await acknowledgedExecution(ctx.execution.localCommand({
                    name: "execution.paths.edit",
                    input: { target, values },
                  }));
                } else {
                  localWrite(ctx, (tx) => {
                    if ("scope" in target) requireScope(user(), target.scope);
                    thisStore.paths.replace(target, values, tx);
                    return true as const;
                  }, changed);
                }
              },
            )
          );
          await (ctx.execution?.wait?.(pending) ?? pending);
          return saved();
        },
      });
    }
    rpc.register("programs.container", {
      execution: {
        ...localResultExecution(scope, changed, saved),
        durable: "programs.container",
      },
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
      handler: async (ctx, setting) => {
        if (ctx.execution?.localCommand) {
          await ctx.execution.localCommand({
            name: "programs.container",
            input: setting,
          });
        } else {localWrite(ctx, (tx) =>
            saveExecution(other, {
              mode: setting.container ? "container" : "host",
              template: setting.template,
            }, tx), changed);}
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

/** The WAL ack publisher borrows notification ports, not mutation access. */
export interface ProgramAckPort {
  readonly policies: { publishCommitted(): void };
  publishCommitted(change: { user: string }): void;
}

/** Read the Programs-owned facts for this transaction, after the effect. */
export type ProgramChangeFacts = (tx: StoreWrite) => ProgramChanges;

function missingProgramOwners(
  programs: ProgramStore,
  order: Pick<ProjectOrderStore, "list">,
  user: string,
  owners: () => ProgramOwnerEvidence,
): string[] {
  if (!programs.auto(user)) return [];
  const known = new Set(programs.list(user).map((row) => row.owner));
  const chosen = programs.members(user);
  const evidence = new Map(owners().map(({ root, owner }) => [root, owner]));
  const missing: string[] = [];
  for (const { id, root } of order.list(user)) {
    const owner = chosen.has(id) ? undefined : evidence.get(root);
    if (owner && !known.has(owner)) {
      missing.push(owner);
      known.add(owner);
    }
  }
  return missing;
}

function ensureProgramOwners(
  programs: ProgramStore,
  order: Pick<ProjectOrderStore, "list">,
  user: string,
  owners: () => ProgramOwnerEvidence,
  tx: StoreWrite,
): void {
  for (const owner of missingProgramOwners(programs, order, user, owners)) {
    programs.ensureAuto(user, owner, tx);
  }
}

function deleteProgram(
  programs: ProgramStore,
  user: string,
  id: string,
  tx: StoreWrite,
): void {
  const row = programs.list(user).find((p) => p.id === id && !p.dismissed);
  if (!row) throw new Error("Unknown program");
  if (row.owner) programs.dismiss(user, id, tx);
  else programs.remove(user, id, tx);
}

function assignProgram(
  programs: ProgramStore,
  order: Pick<ProjectOrderStore, "root" | "move">,
  user: string,
  params: ProgramAssign,
  ensure: () => void,
  tx: StoreWrite,
): void {
  if (!order.root(user, params.project)) throw new Error("Unknown project");
  if (params.program === null) {
    programs.unassign(user, params.project, tx);
    ensure();
  } else programs.assign(user, params.project, params.program, tx);
  if ("before" in params && params.before !== undefined) {
    order.move(user, params.project, { before: params.before }, tx);
  }
  if ("after" in params && params.after !== undefined) {
    order.move(user, params.project, { after: params.after }, tx);
  }
}

function reconcilePrograms(
  programs: ProgramStore,
  order: Pick<ProjectOrderStore, "list" | "root">,
  user: string,
  removed: readonly string[],
  owners: () => ProgramOwnerEvidence,
  tx: StoreWrite,
): void {
  const retired = removed.filter((id) => order.root(user, id) === undefined);
  if (retired.length) programs.forget(user, retired, tx);
  ensureProgramOwners(programs, order, user, owners, tx);
}

function createProgram(
  programs: ProgramStore,
  order: Pick<ProjectOrderStore, "list">,
  user: string,
  { name, projects = [] }: ProgramCreate,
  tx: StoreWrite,
): string {
  if (projects.length) {
    const known = new Set(order.list(user).map(({ id }) => id));
    if (projects.some((id) => !known.has(id))) {
      throw new Error("Unknown project");
    }
  }
  const id = programs.create(user, name, tx);
  for (const project of projects) programs.assign(user, project, id, tx);
  return id;
}

function requireExecutionScope(
  programs: ProgramStore,
  order: Pick<ProjectOrderStore, "root">,
  owner: string,
  target: Pick<ExecutionScope, "kind" | "id">,
): void {
  if (target.kind === "program" && !programs.hasActive(owner, target.id)) {
    throw new HarnessError("params", "Unknown program");
  }
  if (target.kind === "project" && !order.root(owner, target.id)) {
    throw new HarnessError("params", "Unknown project");
  }
}

function mergeProjectExecutionPolicy(
  store: ProgramStore,
  retired: string,
  survivor: string,
  tx: StoreWrite,
): Pick<ExecutionConflict, "kept" | "discarded" | "pathsConflict"> | undefined {
  const scope = { kind: "project", id: retired } as const;
  const survivorScope = { kind: "project", id: survivor } as const;
  const droppedPaths = store.paths.list({ scope });
  const pathsConflict = !!droppedPaths.length &&
    JSON.stringify(droppedPaths) !==
      JSON.stringify(store.paths.list({ scope: survivorScope }));
  if (droppedPaths.length) store.paths.replace({ scope }, [], tx);
  const discardedChoice = store.policies.execution(scope);
  if (!discardedChoice && !pathsConflict) return;
  const discarded = discardedChoice ?? inherit;
  const kept = store.policies.execution(survivorScope) ?? inherit;
  if (discardedChoice) store.policies.setExecution(scope, inherit, tx);
  if (
    !pathsConflict && discarded.mode === kept.mode &&
    (discarded.mode !== "container" ||
      kept.mode === "container" && discarded.template === kept.template)
  ) return;
  return {
    kept,
    discarded,
    ...(pathsConflict ? { pathsConflict: true as const } : {}),
  };
}

/** Topology admission can reuse its detached path facts after rank has settled. */
function programRankOwners(
  evidence: ProjectOrderAdmission["evidence"],
  remotes: ReturnType<Checkouts["remotes"]>,
): ProgramOwnerEvidence {
  const current = new Map(remotes.map((row) => [row.repository, row.owner]));
  const directories = "completeIdentity" in evidence
    ? evidence.completeIdentity
    : evidence.directories;
  return directories.flatMap(({ directory: root, topology }) => {
    const repository = topology?.canonicalRoot ?? root;
    const owner = current.get(repository);
    return owner ? [{ root, repository, owner }] : [];
  });
}

/** Owns Program writes on the durable worker; callers never receive the store. */
export function createProgramWriter(
  db: OtkDb,
  order: ProjectOrderStore,
  signing: SigningStore,
  requests: Requests,
  checkouts: Pick<Checkouts, "remotes">,
) {
  const programs = new ProgramStore(db, signing);
  function changes(
    tx: StoreWrite,
    rank?: ProgramChanges["order"],
  ): ProgramChanges {
    return {
      programs: programs.pendingChanges(tx),
      execution: programs.policies.pendingChanges(tx),
      signing: programs.pendingSigningChanges(tx),
      order: rank ?? order.pendingChanges(tx),
    };
  }
  function currentOwners(
    { owners }: { owners: ProgramOwnerEvidence },
  ): ProgramOwnerEvidence {
    if (!owners.length) return owners;
    const current = new Map(
      checkouts.remotes().map((r) => [r.repository, r.owner]),
    );
    return owners.filter(({ repository, owner }) =>
      current.get(repository) === owner
    );
  }
  function ensure(
    user: string,
    input: { owners: ProgramOwnerEvidence },
    tx: StoreWrite,
  ): void {
    ensureProgramOwners(programs, order, user, () => currentOwners(input), tx);
  }
  const complete = programCommandCompletion(requests, changes);
  const registry: WriterRegistry<
    ProgramCompletionCommands & ProgramMaintenanceCommands
  > = {
    "programs.create": function completeProgramCreate(input, tx) {
      return complete(
        "programs.create",
        input,
        tx,
        (scope) =>
          createProgram(programs, order, input.key.principal, input, scope),
        created,
      );
    },
    "programs.rename": function completeProgramRename(input, tx) {
      return complete("programs.rename", input, tx, (scope) => {
        programs.rename(input.key.principal, input.id, input.name, scope);
        return true as const;
      }, changed);
    },
    "programs.move": function completeProgramMove(input, tx) {
      return complete("programs.move", input, tx, (scope) => {
        programs.move(input.key.principal, input.id, input.target, scope);
        return true as const;
      }, changed);
    },
    "programs.delete": function completeProgramDelete(input, tx) {
      return complete("programs.delete", input, tx, (scope) => {
        deleteProgram(programs, input.key.principal, input.id, scope);
        ensure(input.key.principal, input, scope);
        return true as const;
      }, changed);
    },
    "programs.assign": function completeProgramAssign(input, tx) {
      return complete("programs.assign", input, tx, (scope) => {
        const user = input.key.principal;
        assignProgram(
          programs,
          order,
          user,
          input,
          () => ensure(user, input, scope),
          scope,
        );
        return true as const;
      }, changed);
    },
    "programs.auto": function completeProgramAuto(input, tx) {
      return complete("programs.auto", input, tx, (scope) => {
        programs.setAuto(input.key.principal, input.value, scope);
        ensure(input.key.principal, input, scope);
        return true as const;
      }, changed);
    },
    "programs.unassign": function writeProgramUnassign(input, tx) {
      programs.unassign(input.user, input.project, tx);
      ensure(input.user, input, tx);
      return changes(tx);
    },
    "programs.reconcile": function writeProgramReconciliation(input, tx) {
      reconcilePrograms(
        programs,
        order,
        input.user,
        input.removed,
        () => currentOwners(input),
        tx,
      );
      // Identity can change derived membership even with zero changed rows.
      return { ...changes(tx), topologyUser: input.user };
    },
    "execution.set": function completeExecutionSetting(input, tx) {
      return complete("execution.set", input, tx, (scope) => {
        requireExecutionScope(
          programs,
          order,
          input.key.principal,
          input.target,
        );
        programs.policies.setExecution(input.target, input.setting, scope);
        return true as const;
      }, changed);
    },
    "execution.paths.edit": function completeExecutionPaths(input, tx) {
      const { target, values } = input;
      return complete("execution.paths.edit", input, tx, (scope) => {
        if ("scope" in target) {
          requireExecutionScope(
            programs,
            order,
            input.key.principal,
            target.scope,
          );
        }
        programs.paths.replace(target, values, scope);
        return true as const;
      }, changed);
    },
    "programs.paths.materialize": function materializeExecutionPaths(
      input,
      tx,
    ) {
      programs.paths.materialize(
        input.scope,
        input.instance,
        input.values,
        tx,
      );
      return undefined;
    },
    "programs.container": function completeOtherContainer(input, tx) {
      return complete("programs.container", input, tx, (scope) => {
        programs.setContainer(
          OTHER_CONTAINER_PROGRAM,
          input.container,
          input.template,
          scope,
        );
        return true as const;
      }, changed);
    },
  };
  return {
    registry,
    signingScopes: {
      hasActive(user: string, id: string): boolean {
        return programs.hasActive(user, id);
      },
    },
    mergeExecution(retired: string, survivor: string, tx: StoreWrite) {
      return mergeProjectExecutionPolicy(programs, retired, survivor, tx);
    },
    /** Run inside rank admission, after the checkout and rank writes. */
    reconcileRank(
      rankOrder: ProjectOrderStore,
      command: ProjectOrderAdmission,
      tx: StoreWrite,
    ): ProgramChanges {
      const rank = rankOrder.pendingChanges(tx);
      reconcilePrograms(
        programs,
        rankOrder,
        command.user,
        rank.flatMap(({ removed }) => removed ?? []),
        () => programRankOwners(command.evidence, checkouts.remotes()),
        tx,
      );
      return { ...changes(tx, rank), topologyUser: command.user };
    },
  };
}
