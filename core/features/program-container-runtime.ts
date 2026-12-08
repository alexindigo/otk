// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContainerTemplateStatus,
  type DesiredExecution,
  type DiagnosticSink,
  type ExecutionProfile,
  type ExecutionScope,
  instanceLabel,
  isCancellation,
  OperationFailure,
  OTHER_CONTAINER_PROGRAM,
  type ProgramContainerStatus,
  type ProgramTemplate,
} from "@otk/protocol";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";
import { operationDiagnostic, publicFailure } from "../requests/failures.ts";

interface ContainerLifecycle {
  startContainer(): Promise<void>;
  stopContainer(): Promise<void>;
  applyContainerTemplate?(): Promise<void>;
}

type ContainerTarget = Extract<DesiredExecution, { mode: "container" }>;
type Managed = {
  instance: InstanceRuntime;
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

/** A profile's identity is fixed; its recipe only changes by explicit action. */
export class ProgramContainerRuntime {
  #profiles = new Map<string, Managed>();
  #selected?: (scope: ExecutionScope) => DesiredExecution;
  #legacyFailure?: ReturnType<typeof publicFailure>;
  #launches = new Map<string, Promise<string>>();
  #life?: LifecyclePort;
  #abort = new AbortController();
  lifecycle?: ContainerLifecycle;
  #status?: ProgramContainerStatus;
  #listeners = new Set<() => void>();

  constructor(
    readonly defaultTemplate: string,
    readonly templates: readonly ProgramTemplate[],
    readonly activeTemplate?: string,
    readonly create?: (
      desired: ContainerTarget,
      generation: number,
      signal: AbortSignal,
    ) => Promise<Managed>,
    readonly diagnostic?: DiagnosticSink,
  ) {
    if (activeTemplate) this.#status = "starting";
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
    profile.instance.container = { status: recorded ? "starting" : "stopped" };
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
    for (const { instance, scope } of this.#profiles.values()) {
      const existingSessionsOnly =
        this.instanceFor(this.#selected(scope)) !== instance.descriptor.id;
      const state = instance.container!;
      if (!!state.existingSessionsOnly === existingSessionsOnly) continue;
      instance.container = { ...state, existingSessionsOnly };
      this.#life?.publish(instance);
    }
  }

  bind(lifecycle: LifecyclePort): void {
    this.#life = lifecycle;
    for (const { instance } of this.#profiles.values()) {
      lifecycle.publish(instance);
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
    if (status === "stopped" || status === "restarting") {
      profile.instance.settleTranscript();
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
    profile.instance.container = {
      ...profile.instance.container,
      status,
      failure,
    };
    this.#life?.publish(profile.instance);
    for (const listener of this.#listeners) listener();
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
      ? this.#profiles.get(desired)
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
        : await this.create?.(
          desired,
          1 + (this.#current(desired.scope)?.generation ?? 0),
          this.#abort.signal,
        );
      if (!profile) {
        throw unavailableContainer(
          new Error(`Unknown container instance: ${id}`),
        );
      }
      const key = profile.instance.descriptor.id;
      this.#launches.set(key, launch);
      pin?.(key);
      this.#abort.signal.throwIfAborted();
      await this.#life!.attach(profile.instance);
      this.#abort.signal.throwIfAborted();
      if (!profile.instance.serving) await profile.lifecycle.startContainer();
      if (!profile.instance.serving) {
        throw unavailableContainer(
          new Error(`Container ${key} has not connected`),
        );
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

  async stopInstance(id: string): Promise<void> {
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
    return this.#profiles.has(id);
  }

  publishTemplateStatus(id: string, next: ContainerTemplateStatus): void {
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
    for (const listener of this.#listeners) listener();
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
