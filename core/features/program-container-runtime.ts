// SPDX-License-Identifier: LGPL-3.0-only
import {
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
import { selectCreateSlot } from "../placement.ts";
import { operationDiagnostic, publicFailure } from "../requests/failures.ts";

interface ContainerLifecycle {
  startContainer(): Promise<void>;
  stopContainer(): Promise<void>;
  applyContainerTemplate?(): Promise<void>;
  currentTemplateChanges?(): Promise<ContainerTemplateStatus>;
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
}

type ContainerTarget = Extract<DesiredExecution, { mode: "container" }>;
type Managed = {
  instance: InstanceRuntime;
  additional?: readonly InstanceRuntime[];
  lifecycle: ContainerLifecycle;
  scope: ExecutionScope;
  template: string;
  templateLabel?: string;
  generation: number;
};
type LifecyclePort = {
  attach(instance: InstanceRuntime): Promise<void>;
  publish(instance: InstanceRuntime): void;
};
type Launch = { done: Promise<string>; profileID?: string };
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
  #launches = new Map<string, Launch>();
  #creating = new Map<string, Promise<Managed | undefined>>();
  #activating = new Map<Managed, Promise<void>>();
  #life?: LifecyclePort;
  #abort = new AbortController();
  lifecycle?: ContainerLifecycle;
  #status?: ProgramContainerStatus;
  #listeners = new Set<() => void>();
  #paths?: ContainerPathsStore;
  #templates: readonly ProgramTemplate[];
  #pathWrites: Promise<unknown> = Promise.resolve();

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
      ? this.#instances(profile).map(function instanceID(owner) {
        return owner.descriptor.id;
      })
      : [id];
  }

  #instances(profile: Managed): readonly InstanceRuntime[] {
    return [profile.instance, ...profile.additional ?? []];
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
      if (scopeKey(profile.scope) !== scopeKey(scope)) continue;
      if (!latest || profile.generation > latest.generation) latest = profile;
    }
    return latest;
  }

  add(profile: Managed, recorded = false): Managed {
    this.#profiles.set(profile.instance.descriptor.id, profile);
    for (const instance of this.#instances(profile)) {
      instance.container = { status: recorded ? "starting" : "stopped" };
    }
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
      const existingSessionsOnly =
        this.instanceFor(this.#selected(profile.scope)) !==
          profile.instance.descriptor.id;
      for (const instance of this.#instances(profile)) {
        const state = instance.container!;
        if (!!state.existingSessionsOnly === existingSessionsOnly) continue;
        instance.container = { ...state, existingSessionsOnly };
        this.#life?.publish(instance);
      }
    }
  }

  bind(lifecycle: LifecyclePort): void {
    this.#life = lifecycle;
    for (const profile of this.#profiles.values()) {
      for (const instance of this.#instances(profile)) {
        lifecycle.publish(instance);
      }
    }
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
  ): ExecutionProfile[] {
    const targetsByScope = new Map(
      targets.map((target) => [scopeKey(target.scope), target]),
    );
    const rows: ExecutionProfile[] = [];
    for (
      const { instance, scope, template, templateLabel } of this.#profiles
        .values()
    ) {
      const id = instance.descriptor.id;
      const chosen = targetsByScope.get(scopeKey(scope));
      const selected = chosen !== undefined && this.instanceFor(chosen) === id;
      const state = instance.container!;
      const title = templateLabel ?? this.templateLabel(template);
      rows.push({
        key: id,
        instance: id,
        scope,
        scopes: selected ? [scope] : [],
        label: label(scope),
        template,
        templateLabel: title,
        status: state.status === "restarting" ? "reconnecting" : state.status,
        ...counts(id),
        failure: state.failure,
        fact: state.failure?.facts?.reason,
        templateChanged: state.templateChanged,
        templateError: state.templateError,
        controls: state.status !== "needs-recovery",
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
      instance.container = { ...instance.container, status, failure };
      this.#life?.publish(instance);
    }
    for (const listener of this.#listeners) listener();
  }

  /** Capture placement once. Concurrent callers share profile creation and
   * activation; a pinned receipt or existing session only names its owner. */
  start(
    desired: ContainerTarget | string,
    pin?: (id: string) => void,
    slot?: string,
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
    const key = JSON.stringify([id ?? desired, slot]);
    const previous = this.#launches.get(key);
    if (previous) {
      return previous.done.then((id) => {
        pin?.(id);
        return id;
      });
    }
    const done = Promise.resolve().then(async () => {
      const profile = id
        ? prior ?? this.#profiles.get(id)
        : typeof desired === "string"
        ? undefined
        : await this.#createProfileOnce(desired);
      if (!profile) {
        throw unavailableContainer(
          new Error(`Unknown container instance: ${id}`),
        );
      }
      const primary = profile.instance.descriptor.id;
      launch.profileID = primary;
      let selected = typeof desired === "string" ? desired : primary;
      if (slot === undefined) pin?.(selected);
      await this.#activateProfile(profile);
      const adapters = this.#instances(profile);
      if (slot !== undefined) {
        selected = selectCreateSlot(
          slot,
          primary,
          adapters.map((adapter) => adapter.descriptor),
          (id) => {
            const status = adapters.find((adapter) =>
              adapter.descriptor.id === id
            )
              ?.container?.status;
            return status !== "error" && status !== "needs-recovery";
          },
        );
        pin?.(selected);
      }
      const adapter = adapters.find((owner) =>
        owner.descriptor.id === selected
      ) ??
        profile.instance;
      await awaitServing(adapter, {
        signal: this.#abort.signal,
        timeoutMs: startServingTimeoutMs,
      });
      return selected;
    }).catch((cause) => {
      if (isCancellation(cause)) throw cause;
      throw cause instanceof OperationFailure
        ? cause
        : unavailableContainer(cause);
    }).finally(() => {
      this.#launches.delete(key);
    });
    const launch: Launch = {
      done,
      profileID: prior?.instance.descriptor.id ?? id,
    };
    this.#launches.set(key, launch);
    return done;
  }

  #createProfileOnce(desired: ContainerTarget): Promise<Managed | undefined> {
    const key = JSON.stringify([scopeKey(desired.scope), desired.template]);
    const current = this.#creating.get(key);
    if (current) return current;
    const creating = Promise.resolve().then(() => this.createProfile(desired))
      .finally(() => this.#creating.delete(key));
    this.#creating.set(key, creating);
    return creating;
  }

  #activateProfile(profile: Managed): Promise<void> {
    const current = this.#activating.get(profile);
    if (current) return current;
    function running() {
      return profile.instance.container?.status === "running";
    }
    const activation = Promise.resolve().then(async () => {
      this.#abort.signal.throwIfAborted();
      const primary = this.#life!.attach(profile.instance);
      for (const extra of profile.additional ?? []) {
        void this.#life!.attach(extra);
      }
      // A running container can serve a secondary independently of the
      // primary's native bootstrap. A stopped container still needs its controller.
      if (running()) {
        void primary.catch(() => {}); // Instance attachment reports its own failure.
        return;
      }
      await primary;
      this.#abort.signal.throwIfAborted();
      if (!running()) {
        await profile.lifecycle.startContainer();
      }
    }).finally(() => this.#activating.delete(profile));
    this.#activating.set(profile, activation);
    return activation;
  }

  private createProfile(desired: ContainerTarget) {
    const create = () => {
      const prior = this.#current(desired.scope);
      return this.create?.(
        desired,
        1 + (prior?.generation ?? 0),
        this.#abort.signal,
        this.#newProfilePaths(desired.scope, prior),
      );
    };
    return this.pathPort
      ? this.serializePathWrite(async () => await create())
      : create();
  }

  async stopInstance(id: string): Promise<void> {
    await Promise.all(
      [...this.#launches.values()].filter((launch) => launch.profileID === id)
        .map((launch) => launch.done),
    );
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
    profile.instance.container = {
      ...state,
      templateChanged: next.templateChanged,
      templateError: next.templateError,
    };
    this.#life?.publish(profile.instance);
    if (notify) { for (const listener of this.#listeners) listener(); }
  }

  async applyInstanceTemplate(id: string): Promise<void> {
    this.#abort.signal.throwIfAborted();
    const profile = this.#profiles.get(id);
    if (!profile?.lifecycle.applyContainerTemplate) {
      throw unavailableContainer(
        new Error(`Unknown container instance: ${id}`),
      );
    }
    await profile.instance.maintainContainer(() =>
      profile.lifecycle.applyContainerTemplate!()
    );
  }

  async closeAdmission(): Promise<void> {
    this.#abort.abort();
    // Stop aborts the watcher/launch before joining it. No new profile can
    // enter the registry after the creation port sees the abort.
    const closing = await Promise.allSettled(
      [...this.#profiles.values()].map(({ instance }) => instance.stop()),
    );
    await Promise.allSettled(
      [...this.#launches.values()].map((launch) => launch.done),
    );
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
