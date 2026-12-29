// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, normalize, relative } from "@std/path";
import {
  type ContainerDrainSummary,
  type ContainerTemplateStatus,
  type DesiredExecution,
  type DiagnosticSink,
  type EffectiveContainerPath,
  type ExecutionPathEdit,
  type ExecutionProfile,
  type ExecutionScope,
  instanceLabel,
  isCancellation,
  OperationFailure,
  OTHER_CONTAINER_PROGRAM,
  type ProgramContainerStatus,
  type ProgramTemplate,
  type TemplatePathEdit,
} from "@otk/protocol";
import type {
  ContainerPathOverride,
  ContainerPathsStore,
  ContainerPathTarget,
} from "@otk/store";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";
import { operationDiagnostic, publicFailure } from "../requests/failures.ts";

interface ContainerLifecycle {
  startPlace?(): Promise<void>;
  stopPlace?(): Promise<void>;
  startContainer(): Promise<void>;
  stopContainer(): Promise<void>;
  applyContainerTemplate?(): Promise<void>;
  currentTemplateChanges?(): Promise<ContainerTemplateStatus>;
  activeMounts?(): readonly string[] | undefined;
}

export interface ContainerPathsPort {
  reload(): Promise<readonly ProgramTemplate[]>;
  edit(
    edit: TemplatePathEdit,
    targets: readonly (readonly ContainerPathOverride[])[],
  ): Promise<{ revision: string }>;
  prepare(
    template: string,
    before: readonly ContainerPathOverride[],
    edit: ExecutionPathEdit,
  ): Promise<ContainerPathOverride[]>;
  merge(
    previous: readonly ContainerPathOverride[],
    defaults: readonly ContainerPathOverride[],
  ): ContainerPathOverride[];
  project(
    template: string,
    overrides: readonly ContainerPathOverride[],
  ): readonly EffectiveContainerPath[] | undefined;
  fingerprint(
    template: string,
    overrides: readonly ContainerPathOverride[],
  ): string | undefined;
  normalize?(path: string): string;
}

type ContainerTarget = Extract<DesiredExecution, { mode: "container" }>;
type Managed = {
  instance: InstanceRuntime;
  placeOnly?: boolean;
  primary?: InstanceRuntime;
  additional?: readonly InstanceRuntime[];
  makeAdapter?(kind: string): InstanceRuntime | undefined;
  forgetAdapter?(owner: InstanceRuntime): void;
  lifecycle: ContainerLifecycle;
  scope: ExecutionScope;
  template: string;
  templateLabel?: string;
  generation: number;
  staged?: boolean;
  privateHome?: string;
  promoteProfile?: () => Promise<void>;
  demoteProfile?: () => Promise<void>;
};

function primaryInstance(profile: Managed): InstanceRuntime | undefined {
  if (profile.placeOnly) return;
  return profile.primary ?? profile.instance;
}

/** Order owners by adapter kind; kinds that are not listed stay last. */
export function inAdapterOrder(
  owners: readonly InstanceRuntime[],
  kinds: readonly string[],
): readonly InstanceRuntime[] {
  function rank({ descriptor }: InstanceRuntime): number {
    const index = kinds.indexOf(descriptor.adapterKind ?? descriptor.kind);
    return index < 0 ? kinds.length : index;
  }
  return owners.toSorted((a, b) => rank(a) - rank(b));
}

function normalizePathValue(
  value: string,
  port?: ContainerPathsPort,
): string | undefined {
  if (!value) return undefined;
  try {
    const resolved = port?.normalize ? port.normalize(value) : value;
    return isAbsolute(resolved) ? normalize(resolved) : undefined;
  } catch {
    return undefined;
  }
}

function pathWithin(root: string, candidate: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(candidate)) return false;
  const rest = relative(normalize(root), normalize(candidate));
  return rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest);
}
type LifecyclePort = {
  attach(instance: InstanceRuntime): Promise<void>;
  publish(instance: InstanceRuntime): void;
};
const scopeKey = ({ kind, id }: ExecutionScope) => `${kind}:${id}`;
export const unavailableContainer = (cause: unknown) =>
  new OperationFailure(
    "rejected",
    "instance.unavailable",
    cause,
    {
      reason: "The selected container is unavailable. No work was sent.",
      recovery: "Retry after the selected container is available.",
    },
  );

// Match the Docker registration default for InstancePorts.readyTimeout
// (packages/containers/instance.ts:166-176, 763-774).
const startServingTimeoutMs = 60_000;

export async function awaitServing(
  instance: InstanceRuntime,
  { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number },
): Promise<void> {
  signal.throwIfAborted();
  if (instance.serving) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const unsubscribe = instance.onServingChange(
    function servingChanged(serving) {
      if (serving) resolve();
    },
  );
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(function servingTimedOut() {
    reject(unavailableContainer(
      new Error(`Container ${instance.descriptor.id} has not connected`),
    ));
  }, timeoutMs);
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    unsubscribe();
  }
}

/** A profile's identity is fixed; its recipe only changes by explicit action. */
export class ProgramContainerRuntime {
  #profiles = new Map<string, Managed>();
  #selected?: (scope: ExecutionScope) => DesiredExecution;
  #legacyFailure?: ReturnType<typeof publicFailure>;
  #launches = new Map<string, Promise<string>>();
  #life?: LifecyclePort;
  #abort = new AbortController();
  #placeStarts = new WeakMap<Managed, Promise<void>>();
  lifecycle?: ContainerLifecycle;
  #status?: ProgramContainerStatus;
  #listeners = new Set<() => void>();
  #paths?: ContainerPathsStore;
  #templates: readonly ProgramTemplate[];
  #pathWrites: Promise<unknown> = Promise.resolve();
  #drainGuard?: { hasLiveDrain(id: string): boolean };

  constructor(
    readonly defaultTemplate: string,
    templates: readonly ProgramTemplate[],
    readonly activeTemplate?: string,
    readonly create?: (
      desired: ContainerTarget,
      generation: number,
      signal: AbortSignal,
      paths?: {
        overrides: readonly ContainerPathOverride[];
        materialize(instance: string): void;
      },
      options?: { staged?: boolean; sourceHome?: string },
    ) => Promise<Managed>,
    readonly diagnostic?: DiagnosticSink,
    readonly pathPort?: ContainerPathsPort,
    readonly readPlaceEpoch?: (place: string) => number | undefined,
  ) {
    this.#templates = templates;
    if (activeTemplate) this.#status = "starting";
  }

  get templates(): readonly ProgramTemplate[] {
    return this.#templates;
  }

  bindPaths(paths: ContainerPathsStore): void {
    this.#paths = paths;
  }

  pathOverrides(target: ContainerPathTarget): readonly ContainerPathOverride[] {
    return this.#paths?.list(target) ?? [];
  }

  #newProfilePaths(scope: ExecutionScope, prior?: Managed) {
    if (!this.pathPort || !this.#paths) return;
    const paths = this.#paths;
    const overrides = this.pathPort.merge(
      prior
        ? this.pathOverrides({ instance: prior.instance.descriptor.id })
        : [],
      this.pathOverrides({ scope }),
    );
    return {
      overrides,
      materialize: (instance: string) =>
        paths.materialize(scope, instance, overrides),
    };
  }

  #stagedUpgradePaths(sourceID: string) {
    if (!this.#paths) return;
    const paths = this.#paths;
    const overrides = this.pathOverrides({ instance: sourceID });
    return {
      overrides,
      materialize: (instance: string) => paths.replace({ instance }, overrides),
    };
  }

  #effectiveMountPaths(id: string, profile: Managed): string[] {
    if (profile.lifecycle.activeMounts) {
      const live = profile.lifecycle.activeMounts();
      if (!live) return [];
      return live.flatMap((mount) => {
        const resolved = normalizePathValue(mount, this.pathPort);
        return resolved ? [resolved] : [];
      });
    }
    const projected = this.#pathFacts(profile.template, { instance: id });
    if (projected) {
      return projected.flatMap((row) => {
        if (row.removedFromTemplate) return [];
        const resolved = normalizePathValue(row.path, this.pathPort);
        return resolved ? [resolved] : [];
      });
    }
    const template = this.#templates.find((entry) =>
      entry.name === profile.template
    );
    if (!template || "error" in template) return [];
    const active = new Set<string>();
    for (const mount of template.mounts) {
      const resolved = normalizePathValue(mount, this.pathPort);
      if (resolved) active.add(resolved);
    }
    for (const override of this.pathOverrides({ instance: id })) {
      const resolved = normalizePathValue(override.path, this.pathPort);
      if (!resolved) continue;
      if (override.op === "add") active.add(resolved);
      else active.delete(resolved);
    }
    return [...active];
  }

  serializePathWrite<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#pathWrites.then(() => {
      this.#abort.signal.throwIfAborted();
      return run();
    });
    this.#pathWrites = next.catch(() => undefined);
    return next;
  }

  #pathFacts(
    template: string,
    target: ContainerPathTarget,
  ): readonly EffectiveContainerPath[] | undefined {
    return this.pathPort?.project(template, this.pathOverrides(target));
  }

  pathTemplate(target: ContainerPathTarget): string | undefined {
    if ("instance" in target) {
      return this.#profiles.get(target.instance)?.template;
    }
    const scope: ExecutionScope = target.scope.kind === "other"
      ? { kind: "other", id: OTHER_CONTAINER_PROGRAM }
      : { kind: target.scope.kind, id: target.scope.id };
    const desired = this.#selected?.(scope);
    if (desired?.mode === "container" && !this.instanceFor(desired)) {
      return desired.template;
    }
  }

  #pathFingerprints() {
    return new Map(
      [...this.#profiles].map((
        [id, profile],
      ) => [
        id,
        this.pathPort!.fingerprint(
          profile.template,
          this.pathOverrides({ instance: id }),
        ),
      ]),
    );
  }

  async #reloadPathFacts(
    before: Map<string, string | undefined>,
  ): Promise<void> {
    this.#templates = await this.pathPort!.reload();
    const after = this.#pathFingerprints();
    const affected = [...after].filter(([id, fingerprint]) =>
      before.get(id) !== fingerprint
    );
    const updates = await Promise.all(
      affected.map(async ([id]) =>
        [
          id,
          await this.#profiles.get(id)?.lifecycle.currentTemplateChanges?.(),
        ] as const
      ),
    );
    for (const [id, status] of updates) {
      if (status) this.publishTemplateStatus(id, status, false);
    }
    for (const listener of this.#listeners) listener();
  }

  async editTemplatePaths(
    edit: TemplatePathEdit,
  ): Promise<{ revision: string }> {
    const before = this.#pathFingerprints();
    try {
      const targets = [...this.#profiles].filter(([, profile]) =>
        profile.template === edit.template
      )
        .map(([id]) => this.pathOverrides({ instance: id }));
      return await this.pathPort!.edit(edit, targets);
    } finally {
      await this.#reloadPathFacts(before);
    }
  }

  async editExecutionPaths(
    edit: ExecutionPathEdit,
    commit: (
      target: ContainerPathTarget,
      values: readonly ContainerPathOverride[],
    ) => void,
  ): Promise<void> {
    const before = this.#pathFingerprints();
    const port = this.pathPort!;
    const target = "instance" in edit
      ? { instance: edit.instance }
      : { scope: edit.scope };
    const template = this.pathTemplate(target);
    if (!template) {
      throw new OperationFailure("rejected", "invalid-path", undefined, {
        reason: "Container changed; select its current row and try again",
      });
    }
    const values = await port.prepare(
      template,
      this.pathOverrides(target),
      edit,
    );
    if (template !== this.pathTemplate(target)) {
      throw new OperationFailure("rejected", "invalid-path", undefined, {
        reason: "Container changed; select its current row and try again",
      });
    }
    commit(target, values);
    await this.#reloadPathFacts(before);
  }

  get status(): ProgramContainerStatus | undefined {
    return this.#status;
  }

  /** The legacy Other profile cannot stand in for another scope or template. */
  instanceFor(desired: DesiredExecution): string | undefined {
    if (desired.mode === "host") return "host";
    if (this.create) {
      const current = this.#current(desired.scope);
      return current?.template === desired.template
        ? current.instance.descriptor.id
        : desired.scope.kind === "other" && this.#legacyFailure
        ? OTHER_CONTAINER_PROGRAM
        : undefined;
    }
    if (
      desired.scope.kind === "other" && desired.template === this.activeTemplate
    ) {
      return OTHER_CONTAINER_PROGRAM;
    }
  }

  instancesFor(desired: DesiredExecution): readonly string[] {
    const id = this.instanceFor(desired);
    if (!id) return [];
    const profile = this.#profiles.get(id);
    return profile
      ? this.#instances(profile).map((owner) => owner.descriptor.id)
      : [id];
  }

  #instances(profile: Managed): readonly InstanceRuntime[] {
    const primary = primaryInstance(profile);
    return [...primary ? [primary] : [], ...profile.additional ?? []];
  }

  #updateContainer(
    profile: Managed,
    state: NonNullable<InstanceRuntime["container"]>,
  ): void {
    profile.instance.container = state;
    for (const owner of this.#instances(profile)) {
      if (owner !== profile.instance) owner.container = state;
    }
  }

  #publishProfile(profile: Managed): void {
    for (const owner of this.#instances(profile)) this.#life?.publish(owner);
    for (const listener of this.#listeners) listener();
  }

  listProfiles(): readonly Readonly<Managed>[] {
    return [...this.#profiles.values()];
  }

  setPrimaryInstance(id: string, owner: InstanceRuntime | undefined): void {
    const profile = this.#profiles.get(id);
    if (!profile || owner && owner.descriptor.id !== id) {
      throw new Error(`Invalid primary adapter for container ${id}`);
    }
    profile.primary = owner;
    profile.placeOnly = !owner;
    if (owner) owner.container = profile.instance.container;
    this.#publishProfile(profile);
  }

  /** The first additional adapter serves a place-only container, so a live
   * attach must leave the same order as a restart. */
  attachAdditional(
    id: string,
    owner: InstanceRuntime,
    order: readonly string[] = [],
  ): void {
    const profile = this.#profiles.get(id);
    if (!profile || this.#profileForInstance(owner.descriptor.id)) {
      throw new Error(`Invalid additional adapter for container ${id}`);
    }
    owner.container = profile.instance.container;
    profile.additional = inAdapterOrder(
      [...profile.additional ?? [], owner],
      order,
    );
    this.#publishProfile(profile);
  }

  detachAdditional(id: string, slot: string): InstanceRuntime | undefined {
    const profile = this.#profiles.get(id);
    const owner = profile?.additional?.find((entry) =>
      entry.descriptor.id === slot
    );
    if (!profile || !owner) return;
    profile.additional = profile.additional!.filter((entry) => entry !== owner);
    profile.forgetAdapter?.(owner);
    this.#publishProfile(profile);
    return owner;
  }

  #profileForInstance(id: string): Managed | undefined {
    return this.#profiles.get(id) ??
      [...this.#profiles.values()].find((profile) =>
        profile.additional?.some((owner) => owner.descriptor.id === id)
      );
  }

  #current(scope: ExecutionScope): Managed | undefined {
    let latest: Managed | undefined;
    for (const profile of this.#profiles.values()) {
      if (profile.staged) continue;
      if (scopeKey(profile.scope) !== scopeKey(scope)) continue;
      if (!latest || profile.generation > latest.generation) latest = profile;
    }
    return latest;
  }

  #nextGeneration(scope: ExecutionScope): number {
    let max = 0;
    for (const profile of this.#profiles.values()) {
      if (scopeKey(profile.scope) !== scopeKey(scope)) continue;
      if (profile.generation > max) max = profile.generation;
    }
    return max + 1;
  }

  add(profile: Managed, recorded = false): Managed {
    this.#profiles.set(profile.instance.descriptor.id, profile);
    this.#updateContainer(profile, {
      status: recorded ? "starting" : "stopped",
    });
    this.#publishPlacement();
    for (const listener of this.#listeners) listener();
    return profile;
  }

  policy(selected: (scope: ExecutionScope) => DesiredExecution): void {
    this.#selected = selected;
    this.#publishPlacement();
  }

  #publishPlacement(): void {
    if (!this.#selected) return;
    for (const profile of this.#profiles.values()) {
      if (profile.staged) continue;
      const existingSessionsOnly =
        this.instanceFor(this.#selected(profile.scope)) !==
          profile.instance.descriptor.id;
      const state = profile.instance.container!;
      if (!!state.existingSessionsOnly !== existingSessionsOnly) {
        this.#updateContainer(profile, { ...state, existingSessionsOnly });
        for (const instance of this.#instances(profile)) {
          this.#life?.publish(instance);
        }
      }
    }
  }

  bind(lifecycle: LifecyclePort): void {
    this.#life = lifecycle;
    for (const profile of this.#profiles.values()) {
      if (profile.instance.container?.status === "starting") {
        if (profile.lifecycle.startPlace) {
          void this.#startPlace(profile).catch((cause) => {
            this.publishStatus(profile.instance.descriptor.id, "error", cause);
          });
        } else if (profile.placeOnly) {
          void lifecycle.attach(profile.instance);
        }
      }
      for (const instance of this.#instances(profile)) {
        lifecycle.publish(instance);
      }
    }
  }

  #startPlace(profile: Managed): Promise<void> {
    const existing = this.#placeStarts.get(profile);
    if (existing) return existing;
    const starting = profile.lifecycle.startPlace
      ? profile.lifecycle.startPlace()
      : this.#life!.attach(profile.instance);
    this.#placeStarts.set(profile, starting);
    return starting;
  }

  configured(): boolean {
    return !!this.create;
  }

  legacyNeedsRecovery(cause: unknown): void {
    this.#legacyFailure = publicFailure(
      unavailableContainer(cause),
      (key, error) => {
        if (this.diagnostic) {
          operationDiagnostic(
            this.diagnostic,
            "instance.discover",
            key,
            error,
          );
        }
      },
      { actionLabel: "Attaching execution instance" },
    );
  }

  projectLegacyFailure(instances: InstanceRegistry): void {
    if (!this.#legacyFailure) return;
    const id = OTHER_CONTAINER_PROGRAM;
    instances.unavailable.set(id, {
      id,
      kind: "opencode-in-docker",
      version: "",
      label: instanceLabel({ id, kind: "opencode-in-docker" }),
      status: "reconnecting",
      capabilities: [],
      container: { status: "needs-recovery", failure: this.#legacyFailure },
    });
  }

  statusFor(id?: string): ProgramContainerStatus | undefined {
    if (id === OTHER_CONTAINER_PROGRAM && this.#legacyFailure) {
      return "needs-recovery";
    }
    return id ? this.#profiles.get(id)?.instance.container?.status : undefined;
  }

  /** Projection only: unmaterialized targets never acquire a runtime here. */
  places(
    profiles: readonly ExecutionProfile[],
  ): import("@otk/protocol").PlaceProjection[] {
    const places: import("@otk/protocol").PlaceProjection[] = [];
    for (const profile of profiles) {
      if (!profile.instance) continue;
      places.push({
        id: profile.key,
        label: profile.label,
        kind: "container",
        status: this.statusFor(profile.key) ?? profile.status,
        epoch: this.readPlaceEpoch?.(profile.key) ?? 0,
        ...(profile.failure ? { problem: profile.failure } : {}),
      });
    }
    return places;
  }

  /** Projection only: unmaterialized targets never acquire a runtime here. */
  profiles(
    targets: readonly ContainerTarget[],
    label: (scope: ExecutionScope) => string,
    counts: (
      id: string,
    ) => Pick<ExecutionProfile, "sessions" | "projectSessions">,
    drain?: (id: string) => ContainerDrainSummary | undefined,
  ): ExecutionProfile[] {
    const targetsByScope = new Map(
      targets.map((target) => [scopeKey(target.scope), target]),
    );
    const rows: ExecutionProfile[] = [];
    for (
      const {
        instance,
        scope,
        template,
        templateLabel,
        generation,
        staged,
      } of this.#profiles.values()
    ) {
      const id = instance.descriptor.id;
      const chosen = targetsByScope.get(scopeKey(scope));
      const selected = !staged && chosen !== undefined &&
        this.instanceFor(chosen) === id;
      const state = instance.container!;
      const title = templateLabel ?? this.templateLabel(template);
      const summary = drain?.(id);
      rows.push({
        key: id,
        instance: id,
        scope,
        scopes: selected ? [scope] : [],
        label: label(scope),
        template,
        templateLabel: title,
        generation,
        ...(staged ? { staged: true } : {}),
        ...(summary ? { drain: summary } : {}),
        status: state.status === "restarting" ? "reconnecting" : state.status,
        ...counts(id),
        failure: state.failure,
        fact: state.failure?.facts?.reason,
        templateChanged: state.templateChanged,
        templateError: state.templateError,
        controls: !staged && state.status !== "needs-recovery",
        effectivePaths: this.#pathFacts(template, { instance: id }),
      });
    }
    for (const { scope, template } of targets) {
      if (
        rows.some((row) =>
          row.scopes.some((s) => scopeKey(s) === scopeKey(scope))
        )
      ) continue;
      const healthy = this.templates.find((row) => row.name === template);
      const issue = healthy && "error" in healthy
        ? healthy.error
        : !healthy
        ? "Template not found"
        : undefined;
      const legacy = scope.kind === "other" && this.#legacyFailure;
      rows.push({
        key: legacy
          ? OTHER_CONTAINER_PROGRAM
          : JSON.stringify([scope.kind, scope.id, template]),
        ...(legacy ? { instance: OTHER_CONTAINER_PROGRAM } : {}),
        scope,
        scopes: [scope],
        label: label(scope),
        template,
        templateLabel: this.templateLabel(template),
        sessions: 0,
        status: legacy ? "needs-recovery" : issue ? "error" : "not-started",
        ...(legacy ? { failure: legacy } : {}),
        fact: issue,
        controls: !legacy && !issue,
        effectivePaths: this.#pathFacts(template, { scope }),
      });
    }
    return rows;
  }

  templateLabel(name: string): string {
    const entry = this.templates.find((item) => item.name === name);
    return entry && "label" in entry ? entry.label : name;
  }

  publishStatus(
    id: string,
    status: ProgramContainerStatus,
    cause?: unknown,
  ): void {
    if (this.#abort.signal.aborted) return;
    const profile = this.#profiles.get(id);
    if (!profile || (profile.instance.container?.status === status && !cause)) {
      return;
    }
    const failure = cause && this.diagnostic && !isCancellation(cause)
      ? publicFailure(
        unavailableContainer(cause),
        (key, error) =>
          operationDiagnostic(
            this.diagnostic!,
            "instance.lifecycle",
            key,
            error,
          ),
        {
          actionLabel: "Starting execution instance",
          target: { label: instanceLabel(profile.instance.descriptor) },
        },
      )
      : undefined;
    for (const instance of this.#instances(profile)) {
      if (status === "stopped" || status === "restarting") {
        instance.settleTranscript();
      }
    }
    this.#updateContainer(profile, {
      ...profile.instance.container,
      status,
      failure,
    });
    this.#publishProfile(profile);
  }

  /** Capture placement once. Concurrent callers share profile creation and
   * activation; a pinned receipt or existing session only names its owner. */
  start(
    desired: ContainerTarget | string,
    pin?: (id: string) => void,
  ): Promise<string> {
    this.#abort.signal.throwIfAborted();
    if (
      this.#legacyFailure &&
      (typeof desired === "string" ? desired : this.instanceFor(desired)) ===
        OTHER_CONTAINER_PROGRAM
    ) {
      return Promise.reject(
        unavailableContainer(
          new Error(
            "Bind the legacy Other profile to its owning OTK state directory first",
          ),
        ),
      );
    }
    const prior = typeof desired === "string"
      ? this.#profileForInstance(desired)
      : undefined;
    const id = typeof desired === "string"
      ? desired
      : this.instanceFor(desired);
    const key = id ?? JSON.stringify([desired]);
    const previous = this.#launches.get(key);
    if (previous) {
      return previous.then((id) => {
        pin?.(id);
        return id;
      });
    }
    const launch = Promise.resolve().then(async () => {
      const profile = id
        ? prior ?? this.#profiles.get(id)
        : typeof desired === "string"
        ? undefined
        : await this.createProfile(desired);
      if (!profile) {
        throw unavailableContainer(
          new Error(`Unknown container instance: ${id}`),
        );
      }
      const adapter = profile.placeOnly
        ? profile.additional?.find(function selects(owner) {
          return typeof desired !== "string" ||
            desired === profile.instance.descriptor.id ||
            desired === owner.descriptor.id;
        })
        : typeof desired === "string"
        ? this.#instances(profile).find(function selects(owner) {
          return owner.descriptor.id === desired;
        }) ?? primaryInstance(profile)
        : primaryInstance(profile);
      const key = !profile.placeOnly && typeof desired === "string"
        ? desired
        : adapter?.descriptor.id ?? profile.instance.descriptor.id;
      this.#launches.set(key, launch);
      pin?.(key);
      this.#abort.signal.throwIfAborted();
      await this.#startPlace(profile);
      const primary = primaryInstance(profile);
      if (primary && primary !== profile.instance) {
        await this.#life!.attach(primary);
      }
      for (const extra of profile.additional ?? []) {
        void this.#life!.attach(extra);
      }
      this.#abort.signal.throwIfAborted();
      if (profile.instance.container?.status !== "running") {
        await profile.lifecycle.startContainer();
      }
      if (adapter) {
        await awaitServing(adapter, {
          signal: this.#abort.signal,
          timeoutMs: startServingTimeoutMs,
        });
      }
      return key;
    }).catch((cause) => {
      if (isCancellation(cause)) throw cause;
      throw cause instanceof OperationFailure
        ? cause
        : unavailableContainer(cause);
    }).finally(() => {
      for (const [id, current] of this.#launches) {
        if (current === launch) this.#launches.delete(id);
      }
    });
    this.#launches.set(key, launch);
    return launch;
  }

  private createProfile(desired: ContainerTarget) {
    const create = () => {
      const prior = this.#current(desired.scope);
      return this.create?.(
        desired,
        this.#nextGeneration(desired.scope),
        this.#abort.signal,
        this.#newProfilePaths(desired.scope, prior),
      );
    };
    return this.pathPort
      ? this.serializePathWrite(async () => await create())
      : create();
  }

  async createStagedUpgradeProfile(sourceID: string): Promise<string> {
    this.#abort.signal.throwIfAborted();
    if (!this.create) {
      throw unavailableContainer(
        new Error("Container creation is not configured"),
      );
    }
    const create = async (): Promise<Managed> => {
      const source = this.#profiles.get(sourceID);
      if (!source) {
        throw unavailableContainer(
          new Error(`Unknown container instance: ${sourceID}`),
        );
      }
      if (source.staged) {
        throw unavailableContainer(
          new Error(`Cannot upgrade staged container instance: ${sourceID}`),
        );
      }
      if (this.pathPort) {
        this.#templates = await this.pathPort.reload();
      }
      const desired: ContainerTarget = {
        mode: "container",
        scope: source.scope,
        template: source.template,
      };
      const created = await this.create!(
        desired,
        this.#nextGeneration(source.scope),
        this.#abort.signal,
        this.#stagedUpgradePaths(sourceID),
        { staged: true, sourceHome: source.privateHome },
      );
      const id = created.instance.descriptor.id;
      const registered = this.#profiles.get(id);
      if (!registered) {
        return this.add({ ...created, staged: true });
      }
      if (!registered.staged) {
        registered.staged = true;
        this.#publishPlacement();
        for (const listener of this.#listeners) listener();
      }
      return registered;
    };
    const profile = this.pathPort
      ? await this.serializePathWrite(create)
      : await create();
    return profile.instance.descriptor.id;
  }

  async promoteStagedProfile(targetID: string): Promise<void> {
    this.#abort.signal.throwIfAborted();
    const profile = this.#profiles.get(targetID);
    if (!profile) {
      throw unavailableContainer(
        new Error(`Unknown container instance: ${targetID}`),
      );
    }
    if (!profile.staged) return;
    await profile.promoteProfile?.();
    profile.staged = false;
    this.#publishPlacement();
    for (const listener of this.#listeners) listener();
  }

  async demoteProfile(targetID: string): Promise<void> {
    this.#abort.signal.throwIfAborted();
    const profile = this.#profiles.get(targetID);
    if (!profile) {
      throw unavailableContainer(
        new Error(`Unknown container instance: ${targetID}`),
      );
    }
    if (profile.staged) return;
    await profile.demoteProfile?.();
    profile.staged = true;
    this.#publishPlacement();
    for (const listener of this.#listeners) listener();
  }

  previousCurrentForScope(
    scope: ExecutionScope,
    excludeID: string,
  ): string | undefined {
    let latest: Managed | undefined;
    for (const profile of this.#profiles.values()) {
      if (profile.staged) continue;
      if (profile.instance.descriptor.id === excludeID) continue;
      if (scopeKey(profile.scope) !== scopeKey(scope)) continue;
      if (!latest || profile.generation > latest.generation) latest = profile;
    }
    return latest?.instance.descriptor.id;
  }

  isStaged(id: string): boolean {
    return this.#profileForInstance(id)?.staged === true;
  }

  isCurrent(id: string): boolean {
    const profile = this.#profiles.get(id);
    if (!profile || profile.staged) return false;
    return this.#current(profile.scope)?.instance.descriptor.id === id;
  }

  profileInstances(id: string): readonly InstanceRuntime[] {
    const profile = this.#profileForInstance(id);
    return profile ? this.#instances(profile) : [];
  }

  profileScope(id: string): ExecutionScope | undefined {
    return this.#profileForInstance(id)?.scope;
  }

  currentForScope(scope: ExecutionScope): string | undefined {
    return this.#current(scope)?.instance.descriptor.id;
  }

  stagedProfiles(): readonly { id: string; scope: ExecutionScope }[] {
    const out: { id: string; scope: ExecutionScope }[] = [];
    for (const profile of this.#profiles.values()) {
      if (profile.staged) {
        out.push({ id: profile.instance.descriptor.id, scope: profile.scope });
      }
    }
    return out;
  }

  refreshPlacement(): void {
    this.#publishPlacement();
    for (const listener of this.#listeners) listener();
  }

  bindDrainGuard(guard: { hasLiveDrain(id: string): boolean }): void {
    this.#drainGuard = guard;
  }

  directoryInTargetMounts(
    targetID: string,
    directory: string,
    sourceID?: string,
  ): boolean {
    const target = this.#profiles.get(targetID);
    if (!target) return false;
    const dir = normalizePathValue(directory, this.pathPort);
    if (!dir) return false;
    if (sourceID) {
      const source = this.#profiles.get(sourceID);
      if (source?.privateHome) {
        const sourceHome = normalizePathValue(
          source.privateHome,
          this.pathPort,
        );
        if (sourceHome && pathWithin(sourceHome, dir)) return false;
      }
    }
    if (target.privateHome) {
      const targetHome = normalizePathValue(target.privateHome, this.pathPort);
      if (targetHome && pathWithin(targetHome, dir)) return false;
    }
    return this.#effectiveMountPaths(targetID, target).some((mount) =>
      pathWithin(mount, dir)
    );
  }

  async stopInstance(
    id: string,
    options?: { allowDraining?: boolean },
  ): Promise<void> {
    if (!options?.allowDraining && this.#drainGuard?.hasLiveDrain(id)) {
      throw new OperationFailure("rejected", "container-draining", undefined, {
        reason:
          "Cannot stop a container participating in an active upgrade or drain. Cancel the drain first.",
      });
    }
    await this.#launches.get(id);
    const profile = this.#profiles.get(id);
    if (!profile) {
      throw unavailableContainer(
        new Error(`Unknown container instance: ${id}`),
      );
    }
    await profile.lifecycle.stopContainer();
  }

  knows(id: string): boolean {
    return !!this.#profileForInstance(id);
  }

  publishTemplateStatus(
    id: string,
    next: ContainerTemplateStatus,
    notify = true,
  ): void {
    if (this.#abort.signal.aborted) return;
    const profile = this.#profiles.get(id);
    const state = profile?.instance.container;
    if (
      !profile || !state || state.templateError === next.templateError &&
        JSON.stringify(state.templateChanged) ===
          JSON.stringify(next.templateChanged)
    ) return;
    this.#updateContainer(profile, {
      ...state,
      templateChanged: next.templateChanged,
      templateError: next.templateError,
    });
    for (const owner of this.#instances(profile)) this.#life?.publish(owner);
    if (notify) { for (const listener of this.#listeners) listener(); }
  }

  async applyInstanceTemplate(id: string): Promise<void> {
    this.#abort.signal.throwIfAborted();
    if (this.#drainGuard?.hasLiveDrain(id)) {
      throw new OperationFailure("rejected", "container-draining", undefined, {
        reason:
          "Cannot apply template changes while this container is participating in an active upgrade or drain.",
      });
    }
    const profile = this.#profiles.get(id);
    if (!profile?.lifecycle.applyContainerTemplate) {
      throw unavailableContainer(
        new Error(`Unknown container instance: ${id}`),
      );
    }
    await (primaryInstance(profile) ?? profile.instance).maintainContainer(() =>
      profile.lifecycle.applyContainerTemplate!()
    );
  }

  async closeAdmission(): Promise<void> {
    this.#abort.abort();
    // Stop aborts the watcher/launch before joining it. No new profile can
    // enter the registry after the creation port sees the abort.
    const closing = await Promise.allSettled(
      [...this.#profiles.values()].flatMap((profile) =>
        profile.lifecycle.stopPlace
          ? [
            profile.lifecycle.stopPlace(),
            ...this.#instances(profile).map((owner) => owner.stop()),
          ]
          : [profile.instance.stop()]
      ),
    );
    await Promise.allSettled(this.#launches.values());
    const failures = closing.flatMap((value) =>
      value.status === "rejected" ? [value.reason] : []
    );
    if (failures.length) {
      throw new AggregateError(failures, "Container detach failed");
    }
  }

  bindLifecycle(lifecycle: ContainerLifecycle): void {
    this.lifecycle = lifecycle;
  }

  setStatus(status: ProgramContainerStatus): void {
    if (status === this.#status) return;
    this.#status = status;
    for (const listener of this.#listeners) listener();
  }

  listen(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
