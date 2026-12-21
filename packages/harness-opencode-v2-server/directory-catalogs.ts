// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CatalogDemand,
  CatalogDemandIntent,
  CatalogReadPort,
  CatalogValue,
  DirectoryCatalog,
  DirectoryCatalogKinds,
} from "./catalog-facts.ts";
import type { PublicFailureFact } from "@otk/contract";
import { CatalogFiles } from "./catalog-files.ts";
import { CatalogFileWatch } from "./catalog-file-watch.ts";
import {
  V2FailureCause as FailureCause,
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";

type Acquire<K extends keyof DirectoryCatalogKinds> = (
  directory: string,
  signal: AbortSignal,
  owner: string,
  intent: CatalogDemandIntent,
  promotion?: AbortSignal,
  onAdmitted?: () => void,
) => Promise<DirectoryCatalogKinds[K]>;
export type SnapshotCatalogKind = "agents" | "models";
type SnapshotValues = Pick<DirectoryCatalogKinds, SnapshotCatalogKind>;
export interface DirectoryCatalogSnapshots {
  read<K extends SnapshotCatalogKind>(
    directory: string,
    kind: K,
  ): SnapshotValues[K] | undefined;
  save<K extends SnapshotCatalogKind>(
    directory: string,
    kind: K,
    value: SnapshotValues[K],
  ): void;
}
const snapshotKinds = ["agents", "models"] as const;
const snapshotKind = (
  kind: keyof DirectoryCatalogKinds,
): kind is SnapshotCatalogKind => kind === "agents" || kind === "models";
export type CatalogContributions = {
  [K in keyof DirectoryCatalogKinds]?: Acquire<K> | { read: Acquire<K> };
};
interface KindState {
  state: CatalogValue<unknown>;
  publishedFailure?: { causeKey: string; diagnosticID: string };
  dirty: boolean;
  work?: Promise<unknown>;
  intent: CatalogDemandIntent;
  demanded?: boolean;
  subscriberDemanded?: boolean;
  acquisition?: AbortController;
  promotion?: AbortController;
}
const promoted = Symbol("catalog consumer demand");
interface Resource {
  directory: string;
  generation: string;
  revision: number;
  refs: number;
  subscriptions: number;
  owner: string;
  controller: AbortController;
  kinds: Map<keyof DirectoryCatalogKinds, KindState>;
  listeners: Set<() => void>;
  files?: CatalogFiles;
  observation?: CatalogFileWatch;
  fileRefs: number;
  fileObservers: number;
  filesRevision: number;
  fileController: AbortController;
}

/** Decide whether a directory catalog kind transition should publish to subscribers. */
export function shouldPublishCatalogKind(
  kind: keyof DirectoryCatalogKinds,
  state: {
    fileObservers: number;
    subscriptions: number;
    subscriberDemanded?: boolean;
  },
): boolean {
  if (kind !== "files") return true;
  return state.fileObservers > 0 ||
    (state.subscriptions > 0 && state.subscriberDemanded === true);
}

function shouldPublishKind(
  resource: Resource,
  kind: keyof DirectoryCatalogKinds,
): boolean {
  return shouldPublishCatalogKind(kind, {
    fileObservers: resource.fileObservers,
    subscriptions: resource.subscriptions,
    subscriberDemanded: resource.kinds.get(kind)?.subscriberDemanded,
  });
}
export interface CatalogLease {
  snapshot(): DirectoryCatalog;
  subscribe(listener: () => void): () => void;
  get<K extends keyof DirectoryCatalogKinds>(
    kind: K,
    signal?: AbortSignal,
    intent?: CatalogDemandIntent,
  ): Promise<DirectoryCatalogKinds[K]>;
  refresh(
    signal?: AbortSignal,
    kinds?: readonly (keyof DirectoryCatalogKinds)[],
  ): Promise<void>;
  release(): void;
}
export interface DirectoryCatalogOptions {
  pending: number;
  /** Absolute acquisition budget, including admission and invalidated attempts. */
  requestms?: number;
  contributions?: CatalogContributions;
  /** Only project file discovery is filesystem-driven. Native config is event-driven. */
  watchFiles?: boolean;
  watch?: (paths: readonly string[]) => Deno.FsWatcher;
  diagnostic?: (error: unknown) => void;
}
function cancellable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then((value) => {
      signal.removeEventListener("abort", abort);
      if (!signal.aborted) resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
    if (signal.aborted) abort();
  });
}
function detached<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return cancellable(work, signal).then((value) => structuredClone(value));
}
/** A catalog notice spans retries, but the thrown failure still identifies its attempt. */
function catalogFailureForPublication(
  item: KindState,
  cause: unknown,
): PublicFailureFact {
  const authored =
    cause instanceof OperationFailure || cause instanceof FailureCause
      ? cause.facts
      : undefined;
  const failure: PublicFailureFact = {
    code: "native.unavailable",
    retry: "same-intent",
    diagnosticID: cause instanceof OperationFailure
      ? cause.diagnosticID
      : crypto.randomUUID(),
    facts: { ...authored },
  };
  const { status, reason } = failure.facts ?? {};
  // A generic unavailable outcome alone cannot distinguish otherwise unknown causes.
  if (status === undefined && !reason) {
    item.publishedFailure = undefined;
    return failure;
  }
  const causeKey = JSON.stringify([
    cause instanceof OperationFailure || cause instanceof HarnessError
      ? cause.code
      : undefined,
    cause instanceof OperationFailure ? cause.outcome : failure.facts?.outcome,
    status,
    reason,
  ]);
  const previous = item.publishedFailure;
  const published = previous?.causeKey === causeKey
    ? previous
    : { causeKey, diagnosticID: failure.diagnosticID };
  item.publishedFailure = published;
  return { ...failure, diagnosticID: published.diagnosticID };
}
/** One canonical volatile value per directory/kind, borrowed by every consumer. */
export class DirectoryCatalogs {
  #resources = new Map<string, Resource>();
  #legacy = new Map<string, CatalogLease>();
  #callers = new Map<string, number>();
  #pending = new Set<Promise<unknown>>();
  #contributions: CatalogContributions;
  #snapshots?: DirectoryCatalogSnapshots;
  constructor(
    readonly reads: CatalogReadPort,
    readonly options: DirectoryCatalogOptions,
  ) {
    this.#contributions = {
      agents: (directory, signal, owner, intent) =>
        reads.read("catalog.agents", { directory }, {
          owner,
          priority: intent === "warm" ? "background" : "user",
          signal,
        }),
      commands: (directory, signal, owner, intent) =>
        reads.read("catalog.commands", { directory }, {
          owner,
          priority: intent === "warm" ? "background" : "user",
          signal,
        }),
      skills: (directory, signal, owner, intent) =>
        reads.read("catalog.skills", { directory }, {
          owner,
          priority: intent === "warm" ? "background" : "user",
          signal,
        }),
      models: (directory, signal, owner, intent) =>
        reads.read("catalog.models", { directory }, {
          owner,
          priority: intent === "warm" ? "background" : "user",
          signal,
        }),
      resources: (directory, signal, owner, intent) =>
        reads.read("catalog.resources", { directory }, {
          owner,
          priority: intent === "warm" ? "background" : "user",
          signal,
        }),
      files: (directory, signal, _owner, intent) =>
        this.#resources.get(directory)!.files!.read(
          signal,
          intent === "warm" ? "background" : "user",
          this.#resources.get(directory)!.observation,
        ),
      ...options.contributions,
    };
  }
  bindSnapshots(snapshots: DirectoryCatalogSnapshots): void {
    this.#snapshots = snapshots;
  }
  /** Last complete native value, including while refreshing; never a readiness signal or new demand. */
  peek<K extends keyof DirectoryCatalogKinds>(
    directory: string,
    kind: K,
  ): DirectoryCatalogKinds[K] | undefined {
    const item = this.#resources.get(directory)?.kinds.get(kind);
    if (!item || item.state.value === undefined) return;
    return structuredClone(item.state.value) as DirectoryCatalogKinds[K];
  }
  acquire(
    directory: string,
    subscription = false,
    fileMode: "observe" | "read" | "retain" = subscription ? "read" : "observe",
  ): CatalogLease {
    let resource = this.#resources.get(directory);
    if (!resource) {
      const owner = JSON.stringify([
        "directory",
        directory,
        crypto.randomUUID(),
      ]);
      resource = {
        directory,
        owner,
        generation: crypto.randomUUID(),
        revision: 0,
        refs: 0,
        subscriptions: 0,
        fileRefs: 0,
        fileObservers: 0,
        filesRevision: 0,
        fileController: new AbortController(),
        controller: new AbortController(),
        kinds: new Map(),
        listeners: new Set(),
      };
      resource.files = new CatalogFiles(
        directory,
        this.reads,
        owner,
        this.options.pending,
      );
      this.#resources.set(directory, resource);
      for (const kind of snapshotKinds) {
        if (!this.#contributions[kind] || !this.#snapshots) continue;
        try {
          const value = this.#snapshots.read(directory, kind);
          if (value !== undefined) {
            resource.kinds.set(kind, {
              state: {
                state: "digesting",
                transferState: "refreshing",
                revision: 0,
                value,
              },
              intent: "warm",
              dirty: true,
            });
          }
        } catch (error) {
          this.options.diagnostic?.(error);
        }
      }
    }
    resource.refs++;
    if (subscription) resource.subscriptions++;
    const value = resource;
    let live = true;
    let files = false;
    const observe = fileMode !== "read";
    const borrowFiles = () => {
      if (files) return;
      files = true;
      if (value.fileRefs++ === 0) value.fileController = new AbortController();
      if (observe && value.fileObservers++ === 0 && value.kinds.has("files")) {
        value.files?.invalidate();
        value.kinds.get("files")!.dirty = true;
      }
    };
    if (fileMode === "retain") borrowFiles();
    const listeners = new Set<() => void>();
    const check = () => {
      if (!live || value.controller.signal.aborted) {
        throw new DOMException("Catalog lease released", "AbortError");
      }
    };
    const read = <K extends keyof DirectoryCatalogKinds>(
      kind: K,
      intent: CatalogDemandIntent = "consumer",
    ): Promise<DirectoryCatalogKinds[K]> => {
      check();
      if (kind === "files") borrowFiles();
      return this.#get(value, kind, intent);
    };
    return {
      snapshot: () => {
        check();
        return this.#snapshot(value);
      },
      subscribe: (listener) => {
        check();
        value.listeners.add(listener);
        listeners.add(listener);
        return () => {
          value.listeners.delete(listener);
          listeners.delete(listener);
        };
      },
      get: async (kind, signal, intent = "consumer") => {
        return await detached(read(kind, intent), signal);
      },
      refresh: async (signal, kinds) => {
        check();
        signal?.throwIfAborted();
        const selected = kinds ?? [...value.kinds.keys()];
        this.invalidate(directory, selected);
        await detached(
          Promise.all(
            selected.map((kind) =>
              kind === "files" && value.subscriptions > 0 &&
                value.fileObservers === 0
                ? this.#get(value, kind, "consumer", true)
                : read(kind, "consumer")
            ),
          ),
          signal,
        );
      },
      release: () => {
        if (!live) return;
        live = false;
        for (const listener of listeners) value.listeners.delete(listener);
        listeners.clear();
        if (files) this.#releaseFiles(value, observe);
        if (
          subscription && --value.subscriptions === 0 && value.fileRefs === 0
        ) {
          const fileItem = value.kinds.get("files");
          if (fileItem?.subscriberDemanded) {
            value.filesRevision = Math.max(
              value.filesRevision,
              fileItem.state.revision + 1,
            );
            value.kinds.delete("files");
          }
        }
        if (--value.refs === 0) this.#retire(value);
      },
    };
  }
  retainFiles(directory: string, signal: AbortSignal): DirectoryCatalog {
    signal.throwIfAborted();
    const lease = this.acquire(directory, false, "retain");
    signal.addEventListener("abort", lease.release, { once: true });
    return lease.snapshot();
  }

  /** File demand never upgrades a passive directory subscription into an observer. */
  async demand(
    directory: string,
    demand: CatalogDemand,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const resource = this.#resources.get(directory);
    const lease = this.acquire(directory, false, "read");
    try {
      await detached(
        Promise.all(
          demand.kinds.map((kind) =>
            resource?.subscriptions
              ? this.#get(
                resource,
                kind,
                demand.intent,
                kind === "files" ? true : undefined,
              )
              : lease.get(kind, signal, demand.intent)
          ),
        ),
        signal,
      );
    } finally {
      lease.release();
    }
  }
  async get<K extends keyof DirectoryCatalogKinds>(
    directory: string,
    kind: K,
    signal?: AbortSignal,
  ): Promise<DirectoryCatalogKinds[K]> {
    signal?.throwIfAborted();
    if (kind === "files") {
      const lease = this.acquire(directory, false, "read");
      try {
        return await lease.get(kind, signal);
      } finally {
        lease.release();
      }
    }
    let lease = this.#legacy.get(directory);
    if (!lease) this.#legacy.set(directory, lease = this.acquire(directory));
    this.#callers.set(directory, (this.#callers.get(directory) ?? 0) + 1);
    try {
      return await lease.get(kind, signal);
    } finally {
      const callers = (this.#callers.get(directory) ?? 1) - 1;
      if (callers) this.#callers.set(directory, callers);
      else {
        this.#callers.delete(directory);
        const resource = this.#resources.get(directory);
        if (
          resource &&
          ![...resource.kinds.values()].some((item) =>
            item.state.value !== undefined
          )
        ) {
          if (this.#legacy.get(directory) === lease) {
            this.#legacy.delete(directory);
            lease.release();
          }
        }
      }
    }
  }
  #releaseFiles(resource: Resource, observe: boolean): void {
    if (observe && --resource.fileObservers === 0) {
      resource.observation?.close();
      resource.observation = undefined;
    }
    if (--resource.fileRefs !== 0) return;
    const previous = resource.kinds.get("files");
    if (previous) {
      resource.filesRevision = Math.max(
        resource.filesRevision,
        previous.state.revision + 1,
      );
    }
    resource.fileController.abort();
    resource.kinds.delete("files");
    resource.files = new CatalogFiles(
      resource.directory,
      this.reads,
      resource.owner,
      this.options.pending,
    );
    if (
      previous &&
      (previous.state.state === "unavailable" ||
        previous.state.value !== undefined) &&
      resource.listeners.size
    ) {
      this.#publish(resource);
    }
  }
  #snapshot(resource: Resource): DirectoryCatalog {
    return structuredClone({
      directory: resource.directory,
      generation: resource.generation,
      revision: resource.revision,
      paths: Deno.build.os === "windows"
        ? { style: "win32", separator: "\\" }
        : { style: "posix", separator: "/" },
      values: Object.fromEntries(
        (Object.keys(this.#contributions) as (keyof DirectoryCatalogKinds)[])
          .filter((kind) => !!this.#contributions[kind])
          .map((
            kind,
          ) => [
            kind,
            resource.kinds.get(kind)?.state ??
              {
                state: "digesting",
                revision: kind === "files" ? resource.filesRevision : 0,
              },
          ]),
      ),
    }) as DirectoryCatalog;
  }
  #publish(resource: Resource): void {
    if (resource.controller.signal.aborted) return;
    resource.revision++;
    for (const listener of resource.listeners) {
      try {
        listener();
      } catch (error) {
        this.options.diagnostic?.(error);
      }
    }
  }
  #get<K extends keyof DirectoryCatalogKinds>(
    resource: Resource,
    kind: K,
    intent?: CatalogDemandIntent,
    subscriberDemanded?: boolean,
  ): Promise<DirectoryCatalogKinds[K]> {
    const contribution: Acquire<K> | { read: Acquire<K> } | undefined =
      this.#contributions[kind];
    if (!contribution) {
      return Promise.reject(new Error("Catalog kind not selected"));
    }
    const acquire = typeof contribution === "function"
      ? contribution
      : contribution.read;
    if (
      kind === "files" && resource.fileObservers && !resource.observation &&
      (this.options.watch || this.options.watchFiles)
    ) {
      resource.observation = new CatalogFileWatch(
        resource.directory,
        (paths) => this.invalidate(resource.directory, ["files"], paths),
        (work) => this.#track(work),
        this.options.diagnostic,
        this.options.watch,
      );
    }
    let item = resource.kinds.get(kind);
    if (!item) {
      item = {
        state: {
          state: "digesting",
          revision: kind === "files" ? resource.filesRevision : 0,
        },
        dirty: true,
        intent: intent ?? "consumer",
      };
      resource.kinds.set(kind, item);
    }
    if (intent === "consumer" && item.intent === "warm") {
      item.intent = "consumer";
      if (item.promotion) item.promotion.abort();
      else item.acquisition?.abort(promoted);
    }
    item.demanded = true;
    if (subscriberDemanded) item.subscriberDemanded = true;
    if (
      kind === "files" && intent && !item.work && resource.observation?.degraded
    ) {
      resource.files?.invalidate();
      item.dirty = true;
    }
    if (!item.dirty && item.state.state === "ready") {
      return Promise.resolve(item.state.value as DirectoryCatalogKinds[K]);
    }
    const current = item;
    if (!current.work) {
      const controller = resource.controller, owner = resource.owner;
      const signal = kind === "files"
        ? AbortSignal.any([controller.signal, resource.fileController.signal])
        : controller.signal;
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        const reason =
          `The native catalog did not settle while reading ${kind}.`;
        deadline.abort(new FailureCause(reason, { reason }));
      }, this.options.requestms ?? 60_000);
      const work = Promise.resolve().then(async () => {
        do {
          signal.throwIfAborted();
          current.dirty = false;
          current.state = {
            ...current.state,
            state: "digesting",
            failure: undefined,
          };
          if (shouldPublishKind(resource, kind)) this.#publish(resource);
          const acquisition = new AbortController();
          current.acquisition = acquisition;
          // A contribution opts in to live promotion by supplying a read
          // object. The promotion latch is separate from cancellation.
          const promotion = typeof contribution !== "function" &&
              current.intent === "warm"
            ? new AbortController()
            : undefined;
          current.promotion = promotion;
          const attempt = AbortSignal.any([
            signal,
            deadline.signal,
            acquisition.signal,
          ]);
          try {
            attempt.throwIfAborted();
            const value = await cancellable(
              acquire(
                resource.directory,
                attempt,
                owner,
                current.intent,
                promotion?.signal,
              ),
              deadline.signal,
            );
            attempt.throwIfAborted();
            current.publishedFailure = undefined;
            // Invalidation queues a new read, but a complete value is still
            // last-good. Never discard first fill merely because refresh is due.
            if (!current.dirty || snapshotKind(kind)) {
              current.state = {
                state: current.dirty ? "digesting" : "ready",
                ...(current.dirty ? { transferState: "refreshing" } : {}),
                revision: current.state.revision + 1,
                value,
              };
              this.#save(resource.directory, kind, value);
              if (shouldPublishKind(resource, kind)) this.#publish(resource);
            }
          } catch (error) {
            signal.throwIfAborted();
            if (
              acquisition.signal.reason === promoted && !deadline.signal.aborted
            ) {
              current.dirty = true;
              continue;
            }
            const cause = deadline.signal.aborted
              ? deadline.signal.reason
              : error;
            if (shouldPublishKind(resource, kind)) {
              current.state = {
                ...current.state,
                state: "unavailable",
                transferState: undefined,
                failure: catalogFailureForPublication(current, cause),
              };
              this.#publish(resource);
            }
            this.options.diagnostic?.(cause);
            throw cause;
          } finally {
            if (current.acquisition === acquisition) {
              current.acquisition = undefined;
              current.promotion = undefined;
            }
          }
        } while (current.dirty);
        return current.state.value;
      }).finally(() => {
        clearTimeout(timer);
        if (current.work === work) current.work = undefined;
      });
      current.work = work;
      this.#track(work);
    }
    return current.work as Promise<DirectoryCatalogKinds[K]>;
  }
  #track(work: Promise<unknown>): void {
    this.#pending.add(work);
    void work.then(
      () => this.#pending.delete(work),
      () => this.#pending.delete(work),
    );
  }
  #save<K extends keyof DirectoryCatalogKinds>(
    directory: string,
    kind: K,
    value: DirectoryCatalogKinds[K],
  ): void {
    if (!snapshotKind(kind) || !this.#snapshots) return;
    try {
      this.#snapshots.save<SnapshotCatalogKind>(
        directory,
        kind,
        value as DirectoryCatalogKinds[SnapshotCatalogKind],
      );
    } catch (error) {
      this.options.diagnostic?.(error);
    }
  }
  invalidate(
    directory: string,
    kinds?: readonly (keyof DirectoryCatalogKinds)[],
    paths?: readonly string[],
  ): void {
    const resource = this.#resources.get(directory);
    if (!resource) return; // Idle directories are never bootstrapped by invalidation.
    if (!kinds || kinds.includes("files")) resource.files?.invalidate(paths);
    for (const [kind, item] of resource.kinds) {
      if (kinds && !kinds.includes(kind)) continue;
      item.dirty = true;
      if (!item.work && item.demanded) {
        void this.#get(resource, kind).catch(
          () => {/* the resource publishes unavailable */},
        );
      }
    }
  }
  invalidateAll(kinds?: readonly (keyof DirectoryCatalogKinds)[]): void {
    for (const directory of this.#resources.keys()) {
      this.invalidate(directory, kinds);
    }
  }
  /** A checkout-tagged event can change the same project in sibling checkouts. */
  invalidateProject(projectID?: string, directory?: string): void {
    if (!projectID) {
      this.invalidateAll(["project"]);
      return;
    }
    for (const resource of this.#resources.values()) {
      const current = resource.kinds.get("project")?.state.value as
        | DirectoryCatalogKinds["project"]
        | undefined;
      if (
        !current?.length || current.some((row) => row.id === projectID) ||
        resource.directory === directory
      ) {
        this.invalidate(resource.directory, ["project"]);
      }
    }
  }
  /** Native lifecycle authority renews values while preserving borrowed leases. */
  reset(directory?: string): void {
    for (const resource of this.#resources.values()) {
      if (directory !== undefined && resource.directory !== directory) continue;
      resource.controller.abort();
      this.reads.release(resource.owner);
      resource.controller = new AbortController();
      resource.generation = crypto.randomUUID();
      resource.owner = JSON.stringify([
        "directory",
        resource.directory,
        resource.generation,
      ]);
      resource.revision = 0;
      resource.files = new CatalogFiles(
        resource.directory,
        this.reads,
        resource.owner,
        this.options.pending,
      );
      for (const item of resource.kinds.values()) {
        item.dirty = true;
        item.work = undefined;
        item.publishedFailure = undefined;
        item.state = {
          ...item.state,
          state: "digesting",
          failure: undefined,
          transferState: item.state.value === undefined
            ? undefined
            : "refreshing",
        };
      }
      this.#publish(resource);
      for (const kind of resource.kinds.keys()) {
        if (!resource.kinds.get(kind)?.demanded) continue;
        void this.#get(resource, kind).catch(
          () => {/* resource owns unavailable state */},
        );
      }
    }
  }
  #retire(resource: Resource): void {
    if (resource.controller.signal.aborted) return;
    if (this.#resources.get(resource.directory) === resource) {
      this.#resources.delete(resource.directory);
    }
    resource.controller.abort();
    resource.observation?.close();
    resource.observation = undefined;
    this.reads.release(resource.owner);
    resource.listeners.clear();
    resource.kinds.clear();
  }
  async stop(): Promise<void> {
    for (const [directory, resource] of this.#resources) {
      this.#legacy.delete(directory);
      this.#retire(resource);
    }
    await Promise.allSettled(this.#pending);
  }
}
