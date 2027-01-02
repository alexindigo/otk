// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import type { TranscriptPublication } from "./transcript-publication.ts";
import { resolve } from "@std/path";
import type { InstanceDigest } from "./digest/runtime.ts";
import type { InstancePublication, OwnershipMap } from "./index/ownership.ts";
import {
  type ContainerTemplateStatus,
  FailureCause,
  type HarnessInstance,
  type HarnessProblem,
  type HarnessState,
  OperationFailure,
  type ProgramContainerStatus,
  type PublicFailure,
  publicFailureReason,
  randomID,
} from "@otk/protocol";

/** A durable owner wins even if it is unavailable. Only the singleton can
 * serve a key ahead of index admission; the ID's codec is never a selector. */
export function resolveSessionOwner(
  instances: InstanceRegistry,
  ownership: OwnershipMap,
  sessionID: string,
):
  | { kind: "instance"; instance: InstanceRuntime }
  | { kind: "unavailable"; owner: string; instance?: InstanceRuntime }
  | { kind: "unknown" } {
  const owner = ownership.get(sessionID);
  const instance = owner === undefined
    ? instances.size === 1 ? instances.default : undefined
    : instances.get(owner);
  if (!instance?.publication().active()) {
    const unavailable = owner ?? instance?.descriptor.id;
    return unavailable === undefined
      ? { kind: "unknown" }
      : { kind: "unavailable", owner: unavailable, instance };
  }
  return { kind: "instance", instance };
}

/** Core only needs identity; the boot descriptor can also carry native inputs. */
type InstanceIdentity = Readonly<{
  id: string;
  kind: string;
  label?: string;
  displayName?: string;
  profileID?: string;
  adapterKind?: string;
  pluginNamespace?: string;
  upgradeOwner?: string | null;
  protectedLocalPaths?: readonly string[];
}>;
type InstanceStatus =
  | "idle"
  | "starting"
  | "started"
  | "failed"
  | "stopping"
  | "stopped";
type StartResource = {
  start(): Promise<void>;
  stop(): Promise<void>;
};
type ResourceStatus = "attempted" | "started";
type ContainerState = ContainerTemplateStatus & {
  status: ProgramContainerStatus;
  failure?: PublicFailure;
  existingSessionsOnly?: boolean;
};
type TranscriptPort =
  & Pick<
    TranscriptPublication,
    | "bindRetention"
    | "flushRetention"
    | "retain"
    | "rawPage"
    | "heldPreview"
    | "ownerLost"
    | "sessionEnded"
  >
  & Partial<
    Pick<TranscriptPublication, "release" | "resetClock" | "invalidate">
  >;

/** One adapter lifetime, irrespective of native connect/reconnect state. */
export class InstanceRuntime<D extends InstanceIdentity = InstanceIdentity> {
  #container?: ContainerState;
  #servingListeners = new Set<(serving: boolean) => void>();
  #maintenance = false;
  #effects = new Map<string, string>();

  get container(): ContainerState | undefined {
    return this.#container;
  }
  set container(state: ContainerState | undefined) {
    const wasServing = this.serving;
    this.#container = state;
    this.#notifyServingChange(wasServing);
  }

  trackNativeEffect(owner: string, sessionID?: string): () => void {
    this.#effects.set(owner, sessionID ?? owner);
    return () => this.#effects.delete(owner);
  }

  /** Whether any tracked native effect is active for a session ID or owner. */
  hasActiveEffect(sessionOrOwner?: string): boolean {
    if (sessionOrOwner === undefined) return this.#effects.size > 0;
    if (this.#effects.has(sessionOrOwner)) return true;
    for (const value of this.#effects.values()) {
      if (value === sessionOrOwner) return true;
    }
    return false;
  }

  async maintainContainer(work: () => Promise<void>): Promise<void> {
    if (this.#maintenance) {
      throw new OperationFailure("rejected", "container-busy", undefined, {
        reason: "Container lifecycle is busy",
      });
    }
    const count = new Set(this.#effects.values()).size;
    if (count) {
      throw new OperationFailure("rejected", "container-busy", undefined, {
        reason: `Busy: ${count} active ${count === 1 ? "session" : "sessions"}`,
      });
    }
    this.#maintenance = true;
    try {
      await work();
    } finally {
      this.#maintenance = false;
    }
  }

  /** Connection readiness and admission lifetime are separate. Dormant
   * profiles may still serve cached reads but never acquire active inventory. */
  get serving(): boolean {
    return this.publication().active() &&
      (!this.container ||
        this.container.status === "running" &&
          this.connectionState === "connected");
  }
  onServingChange(listener: (serving: boolean) => void): () => void {
    this.#servingListeners.add(listener);
    return () => this.#servingListeners.delete(listener);
  }
  #notifyServingChange(wasServing: boolean): void {
    const serving = this.serving;
    if (wasServing === serving) return;
    for (const listener of this.#servingListeners) listener(serving);
  }
  #connectionState: HarnessState = "connecting";
  connectionProblem?: HarnessProblem;
  #providerGeneration = randomID();
  get connectionState(): HarnessState {
    return this.#connectionState;
  }
  set connectionState(state: HarnessState) {
    if (this.#connectionState === state) return;
    const wasServing = this.serving;
    if (this.#connectionState === "connected") this.settleTranscript();
    this.#connectionState = state;
    this.#providerGeneration = randomID();
    this.#notifyServingChange(wasServing);
  }
  /** Dialog authority, invalidated at native connection boundaries as well as process restarts. */
  get providerGeneration(): string {
    return this.#providerGeneration;
  }
  #generation = 0;
  #initialInventory = false;
  #historyPending = false;
  #inventoryListeners = new Set<() => void>();
  #publicationLifetime = new AbortController();
  #status: InstanceStatus = "idle";
  #resources = new Map<
    string,
    { resource: StartResource; status: ResourceStatus }
  >();
  #stopping?: Promise<void>;
  #startFailure?: OperationFailure;

  constructor(
    readonly descriptor: D,
    readonly harness: Harness,
    readonly digest?: InstanceDigest,
    readonly transcript?: TranscriptPort,
    generationBase = 0,
  ) {
    this.#generation = generationBase;
  }

  get generation(): number {
    return this.#generation;
  }
  get status(): InstanceStatus {
    return this.#status;
  }
  /** Finite reads can run while the connected adapter finishes starting. */
  get readable(): boolean {
    return (this.#status === "starting" || this.#status === "started") &&
      this.serving &&
      this.connectionState === "connected";
  }

  /** Effects wait for both connection and completed startup. */
  get nativeReady(): boolean {
    return this.#status === "started" && this.readable;
  }

  nativeUnavailable(): OperationFailure | undefined {
    if (this.#startFailure) return this.#startFailure;
    if (this.#maintenance) {
      return this.#nativeRejection(
        "Container lifecycle is busy. No work was sent.",
      );
    }
    if (this.connectionState === "unavailable") {
      return this.#nativeRejection(this.connectionProblem?.text);
    }
    const container = this.container;
    if (
      this.publicationSignal.aborted || container &&
        container.status !== "starting" && container.status !== "restarting" &&
        container.status !== "running"
    ) {
      return this.#nativeRejection(container?.failure?.facts?.reason);
    }
  }

  #nativeRejection(
    reason = "The requested harness instance is not ready. No work was sent.",
  ) {
    return new OperationFailure("rejected", "instance.unavailable", undefined, {
      reason: publicFailureReason(reason),
    });
  }

  get initialInventoryPending(): boolean {
    return !!this.digest && !this.#initialInventory;
  }
  get historyPending(): boolean {
    return this.#historyPending;
  }
  historyStarted(): void {
    this.#historyPending = true;
  }
  get publicationSignal(): AbortSignal {
    return this.#publicationLifetime.signal;
  }

  inventoryComplete(): void {
    this.#historyPending = false;
    if (this.#initialInventory || this.publicationSignal.aborted) return;
    this.#initialInventory = true;
    const listeners = this.#inventoryListeners;
    this.#inventoryListeners = new Set();
    for (const complete of listeners) {
      if (this.publicationSignal.aborted) break;
      complete();
    }
  }
  /** One notification for this adapter lifetime, not each reconnect. */
  onInitialInventoryComplete(complete: () => void): () => void {
    if (!this.publication().active()) return () => {};
    if (this.#initialInventory) {
      complete();
      return () => {};
    }
    const listeners = this.#inventoryListeners;
    listeners.add(complete);
    return () => listeners.delete(complete);
  }
  resourceStatus(name: string): ResourceStatus | undefined {
    return this.#resources.get(name)?.status;
  }

  /** Publications are valid only for this instance generation's lifetime. */
  publication(): InstancePublication {
    const generation = this.#status === "idle"
      ? this.#generation + 1
      : this.#generation;
    return {
      instanceID: this.descriptor.id,
      generation,
      active: () =>
        !this.publicationSignal.aborted &&
        (this.#status === "idle"
          ? this.#generation + 1 === generation
          : this.#generation === generation &&
            (this.#status === "starting" || this.#status === "started")),
    };
  }

  retirePublications(): void {
    const wasServing = this.serving;
    this.settleTranscript();
    this.#inventoryListeners.clear();
    this.#publicationLifetime.abort();
    this.#notifyServingChange(wasServing);
  }

  settleTranscript(): void {
    if (this.#status !== "idle" && this.publication().active()) {
      this.transcript?.ownerLost();
    }
  }

  observeSessionTerminal(id: string, state: "idle" | "deleted"): void {
    if (this.#status !== "idle" && this.publication().active()) {
      this.transcript?.sessionEnded(id, state);
    }
  }

  /** Strictly per-session publication reset when one session leaves this owner. */
  releaseSessionTranscript(id: string): void {
    if (!id) return;
    this.transcript?.release?.(id);
    this.transcript?.resetClock?.(id);
    this.transcript?.invalidate?.(id);
  }

  async #acquire(name: string, resource: StartResource): Promise<void> {
    if (this.#resources.has(name)) {
      throw new Error(`Instance resource already attempted: ${name}`);
    }
    const record = { resource, status: "attempted" as ResourceStatus };
    this.#resources.set(name, record);
    await resource.start();
    record.status = "started";
  }

  async start(sink: HarnessSink): Promise<void> {
    if (this.#status !== "idle") throw new Error("Instance already used");
    this.#generation++;
    this.#status = "starting";
    try {
      await this.#acquire("harness", {
        start: () => this.harness.core.start(sink),
        stop: () => this.harness.core.stop(),
      });
      if (this.status === "starting") this.#status = "started";
    } catch (error) {
      if (this.status === "starting") {
        const wasServing = this.serving;
        this.settleTranscript();
        this.#status = "failed";
        const reason = error instanceof FailureCause ||
            error instanceof OperationFailure
          ? error.facts?.reason
          : undefined;
        this.#startFailure = new OperationFailure(
          "rejected",
          "instance.start-failed",
          error,
          {
            reason: publicFailureReason(
              reason ??
                "The requested harness instance failed to start. No work was sent.",
            ),
          },
        );
        this.#notifyServingChange(wasServing);
      }
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.retirePublications();
    this.#status = "stopping";
    return this.#stopping = Promise.resolve().then(async () => {
      const errors = new Set<unknown>();
      // The adapter stops first. A pre-core resource may also be used by the
      // adapter; its joined stop must be idempotent so rollback covers either
      // a skipped adapter start or a partial/failed adapter stop.
      for (const { resource } of [...this.#resources.values()].reverse()) {
        try {
          await resource.stop();
        } catch (error) {
          errors.add(error);
        }
      }
      try {
        await this.digest?.bridge.stop();
      } catch (error) {
        errors.add(error);
      }
      this.#status = "stopped";
      if (errors.size === 1) throw errors.values().next().value;
      if (errors.size) {
        throw new AggregateError(errors, "Instance cleanup failed");
      }
    });
  }
}

/** The default is required; secondary runtimes have independent lifetimes. */
export class InstanceRegistry<D extends InstanceIdentity = InstanceIdentity> {
  readonly #records = new Map<string, InstanceRuntime<D>>();
  readonly #added = new Set<(instance: InstanceRuntime) => void>();
  readonly #removed = new Set<(instance: InstanceRuntime) => void>();
  #nextGenerationBase = 0;
  #default: InstanceRuntime<D>;
  readonly unavailable = new Map<string, HarnessInstance>();

  constructor(
    descriptor: D,
    harness: Harness,
    digest?: InstanceDigest,
    readonly expandable = false,
    transcript?: TranscriptPort,
  ) {
    this.#default = this.add(descriptor, harness, digest, transcript);
  }

  get default(): InstanceRuntime<D> {
    return this.#default;
  }

  add(
    descriptor: D,
    harness: Harness,
    digest?: InstanceDigest,
    transcript?: TranscriptPort,
  ): InstanceRuntime<D> {
    const instance = this.#create(descriptor, harness, digest, transcript);
    this.#insert(instance);
    return instance;
  }

  #create(
    descriptor: D,
    harness: Harness,
    digest?: InstanceDigest,
    transcript?: TranscriptPort,
    replacing?: InstanceRuntime<D>,
  ): InstanceRuntime<D> {
    const occupant = this.#records.get(descriptor.id);
    if (occupant && occupant !== replacing) {
      throw new Error(`Duplicate instance: ${descriptor.id}`);
    }
    if (digest) {
      if (digest.descriptor.id !== descriptor.id) {
        throw new Error(
          `Digest belongs to a different instance: ${descriptor.id}`,
        );
      }
      const directory = resolve(digest.descriptor.digestStatePath);
      for (const current of this.#records.values()) {
        if (
          current !== replacing && current.digest &&
          resolve(current.digest.descriptor.digestStatePath) === directory
        ) {
          throw new Error(
            `Digest directory already owned by ${current.descriptor.id}`,
          );
        }
      }
    }
    return new InstanceRuntime(
      descriptor,
      harness,
      digest,
      transcript,
      this.#nextGenerationBase++,
    );
  }

  #insert(instance: InstanceRuntime<D>): void {
    this.#records.set(instance.descriptor.id, instance);
    for (const added of this.#added) added(instance);
  }

  #remove(instance: InstanceRuntime<D>): void {
    instance.retirePublications();
    this.#records.delete(instance.descriptor.id);
    for (const removed of this.#removed) removed(instance);
  }

  remove(id: string): InstanceRuntime<D> | undefined {
    const instance = this.#records.get(id);
    if (instance === this.#default) {
      throw new Error("Replace the default instance instead of removing it");
    }
    if (instance) this.#remove(instance);
    return instance;
  }

  replaceDefault(
    descriptor: D,
    harness: Harness,
    digest?: InstanceDigest,
    transcript?: TranscriptPort,
  ): { previous: InstanceRuntime<D>; next: InstanceRuntime<D> } {
    const previous = this.#default;
    const next = this.#create(
      descriptor,
      harness,
      digest,
      transcript,
      previous,
    );
    this.#remove(previous);
    this.#default = next;
    this.#insert(next);
    return { previous, next };
  }

  get size(): number {
    return this.#records.size;
  }

  values(): IterableIterator<InstanceRuntime<D>> {
    return this.#records.values();
  }

  onAdd(added: (instance: InstanceRuntime) => void): () => void {
    this.#added.add(added);
    return () => this.#added.delete(added);
  }

  onRemove(removed: (instance: InstanceRuntime) => void): () => void {
    this.#removed.add(removed);
    return () => this.#removed.delete(removed);
  }

  get(id: string): InstanceRuntime<D> | undefined {
    return this.#records.get(id);
  }

  /** Small / standalone compositions have no native startup configuration. */
  static standalone(
    harness: Harness,
    transcript?: TranscriptPort,
  ): InstanceRegistry {
    return new InstanceRegistry(
      {
        id: "standalone",
        kind: harness.core.kind,
        pluginNamespace: harness.core.kind,
      },
      harness,
      undefined,
      false,
      transcript,
    );
  }
}
