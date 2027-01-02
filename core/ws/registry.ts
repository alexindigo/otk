// SPDX-License-Identifier: LGPL-3.0-only
import {
  type Harness,
  HarnessError,
  type SessionIdentityPriority,
} from "@otk/harness";
import {
  type OtkDb,
  processStorage,
  type Requests,
  type SessionDirectory,
  type StorageAvailability,
} from "@otk/store";
import type {
  CapabilityName,
  ExecutionOwner,
  FetchIdentity,
  IndexMetadata,
  RpcMethod,
  RpcResult,
} from "@otk/protocol";
import { object } from "./params.ts";
import type {
  PreparedRequest,
  RequestExecution,
  RpcExecutionPolicy,
} from "../requests/types.ts";
import {
  assertPublicationActive,
  foreignSession,
  type OwnershipMap,
  type SessionAdmission,
} from "../index/ownership.ts";
import { SessionReads } from "../index/session-reads.ts";
import {
  PlacementResolver,
  type PlacementScope,
  selectCreateInstance,
  selectCreateSlot,
} from "../placement.ts";
import { OperationFailure } from "@otk/protocol";
import {
  captureReadConnection,
  NativeReadinessPending,
  readHarnessFailure,
  requireInstanceReadable,
  rethrowHarnessFailure,
  unavailableSessionOwner,
} from "../requests/harness-failure.ts";
import {
  type InstanceRegistry,
  type InstanceRuntime,
  resolveSessionOwner,
} from "../instances.ts";
import { MigratingSessions } from "../requests/migrating.ts";

interface PlacementActivation {
  place(scope: PlacementScope, execution?: RequestExecution): Promise<string>;
  resume(id: string, execution?: RequestExecution): Promise<void>;
  owner?(scope: PlacementScope): ExecutionOwner | undefined;
}

export interface SessionTarget {
  readonly harness: Harness;
  readonly transcript?: Pick<
    import("../transcript-publication.ts").TranscriptPublication,
    "rawPage" | "heldPreview"
  >;
  readonly sessionAdmission?: SessionAdmission;
  readonly providerGeneration?: string;
  readonly available?: boolean;
  readonly historyPending?: boolean;
  readonly executionOwner?: ExecutionOwner;
}

/** Shared resources; features own their validation and operation handlers. */
export interface RpcContext {
  harness: Harness;
  directStore(): OtkDb;
  receiptSuperseded?: Requests["superseded"];
  request?: RequestLifetime;
  execution?: RequestExecution;
  readonly sessionAdmission?: SessionAdmission;
  readonly sessionReads: SessionReads;
  placedTarget(
    scope: PlacementScope,
    execution?: RequestExecution,
  ): SessionTarget;
  preparePlacedTarget?(
    scope: PlacementScope,
    execution?: RequestExecution,
  ): Promise<SessionTarget>;
  prepareSessionTarget?(
    sessionID: string,
    execution?: RequestExecution,
  ): Promise<SessionTarget>;
  instanceTarget(instanceID?: string): SessionTarget;
  sessionTarget(sessionID: string): SessionTarget;
  instanceTargets(): SessionTarget[];
  sessionMetadata?(sessionID: string): IndexMetadata | undefined;
  sessionDirectory(sessionID: string): Promise<string>;
  sessionDirectories(
    sessionIDs: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, string>>;
}

/** Socket-owned leases are distinct from a single read's execution signal. */
export interface RequestLifetime {
  /** Captured view generation: failure/cancellation settles only its own first page. */
  firstPage?(sessionID: string): () => void;
  view?(): import("@otk/protocol").ViewLease;
  entries?(): ReadonlySet<string>;
  id: string;
  signal: AbortSignal;
  defer(release: () => void): void | (() => void);
  publish?(frame: import("@otk/protocol").ServerFrame): void;
}
export interface RpcDefinition<P, R> {
  /** Preserve legacy method absence with one harness. With several, the
   * handler validates the resolved target instead of the default harness. */
  legacyCapability?: CapabilityName;
  // Validation owns P. Policy factories consume it without widening handlers.
  execution?: RpcExecutionPolicy<NoInfer<P>, R>;
  semanticKey?(params: NoInfer<P>): string;
  cancelled?(
    params: NoInfer<P>,
    request?: RequestLifetime,
  ): (() => void) | undefined;
  params(value: Record<string, unknown>): P;
  handler(ctx: RpcContext, params: P): R | Promise<R>;
}
/** Dispatch has no knowledge of feature implementations or method names. */
export class RpcRegistry {
  readonly capabilities = new Set<CapabilityName>();
  readonly migrating: MigratingSessions;
  #resourceSessions = new Set<(resource: string) => string | undefined>();
  #activityListeners = new Set<
    (info: { method: string; sessionID: string; resourceID?: string }) => void
  >();
  attentionKinds: (
    sessionID: string,
    watermark?: number,
  ) => ("permission" | "question" | "form" | "finished")[] = () => [];
  observeTranscriptMarks: (changed: () => void) => () => void = () => () => {};
  observeSessionActivity(
    listener: (
      info: { method: string; sessionID: string; resourceID?: string },
    ) => void,
  ): () => void {
    this.#activityListeners.add(listener);
    return () => this.#activityListeners.delete(listener);
  }
  notifySessionActivity(
    method: string,
    sessionID: string,
    resourceID?: string,
  ): void {
    for (const listener of this.#activityListeners) {
      listener({ method, sessionID, resourceID });
    }
  }
  /** Classify without opening a provider or manufacturing an owner. */
  fetchIdentity(
    id: string,
  ): FetchIdentity & { instanceID: string } | undefined {
    if (!this.#sessions) {
      return { id, instanceID: this.sessionAdmission?.instanceID ?? "default" };
    }
    const { instances } = this.#sessions;
    // The index already published its exact owner. Arbitration must not probe
    // cold IDs against storage or a native adapter on every queue turn.
    const owner = this.context.sessionMetadata?.(id)?.owner;
    const instance = owner === undefined
      ? instances.size === 1 ? instances.default : undefined
      : instances.get(owner);
    if (instance?.publication().active()) {
      return { id, instanceID: instance.descriptor.id };
    }
  }
  #handlers = new Map<
    string,
    (p: Record<string, unknown>) => PreparedRequest
  >();
  readonly context: RpcContext;
  sessionAdmission?: SessionAdmission;
  #stopDefaultUpdates?: () => void;
  #sessionReads: SessionReads;
  #directory?: SessionDirectory;
  #sessions?: {
    instances: InstanceRegistry;
    ownership: OwnershipMap;
    placement: Pick<PlacementResolver, "resolve">;
    activation?: PlacementActivation;
  };
  #policies = new Map<string, RpcExecutionPolicy<never, unknown>>();
  #legacyCapabilities = new Map<string, CapabilityName>();
  constructor(
    harness: Harness | (() => Harness),
    store: OtkDb | undefined,
    readonly observe?: (owner: string, active: boolean) => void,
    readonly metadata?: (sessionID: string) => IndexMetadata | undefined,
    readonly availability: StorageAvailability = store?.availability ??
      processStorage,
    receiptReads?: Pick<Requests, "superseded">,
    migrating: MigratingSessions = new MigratingSessions(),
  ) {
    this.migrating = migrating;
    const sessionAdmission = () => this.sessionAdmission;
    const sessionReads = () => this.#sessionReads;
    this.#sessionReads = new SessionReads(() => ({
      core: this.context.harness.core,
      admission: this.sessionAdmission,
    }));
    this.context = {
      // Composed applications provide the default instance projection. Small
      // registries can still dispatch directly against a standalone harness.
      get harness() {
        return typeof harness === "function" ? harness() : harness;
      },
      get sessionAdmission() {
        return sessionAdmission();
      },
      get sessionReads() {
        return sessionReads();
      },
      directStore() {
        if (!store) throw new Error("This registry has no direct write owner");
        return store;
      },
      receiptSuperseded: receiptReads &&
        ((record) => receiptReads.superseded(record)),
      sessionTarget: (id) => this.#target(id),
      placedTarget: (scope, execution) => {
        if (scope.instance !== undefined && !execution?.instanceID) {
          selectCreateInstance(scope.instance, "", []);
        }
        const id = execution?.instanceID ??
          this.#sessions?.placement.resolve(scope);
        if (scope.slot !== undefined && !execution?.instanceID) {
          const runtime = id !== undefined
            ? this.#sessions?.instances.get(id)
            : undefined;
          const candidates = runtime
            ? [{
              id: runtime.descriptor.id,
              kind: runtime.descriptor.kind,
              adapterKind: runtime.descriptor.adapterKind,
            }]
            : [];
          selectCreateSlot(
            scope.slot,
            id ?? "",
            candidates,
            (candidate) =>
              this.#sessions?.instances.get(candidate)?.nativeReady === true,
          );
        }
        return this.#namedTarget(id, !!execution?.requireNativeReady);
      },
      preparePlacedTarget: async (scope, execution) => {
        const activation = this.#sessions?.activation;
        if (!activation && scope.waitFor) {
          throw new OperationFailure(
            "rejected",
            "instance.unavailable",
            undefined,
            { reason: "The requested container is unavailable." },
          );
        }
        if (!activation) {
          const target = this.context.placedTarget(scope, execution);
          const id = target.sessionAdmission?.instanceID;
          if (id && !execution?.instanceID) await execution?.pinInstance?.(id);
          return target;
        }
        const owner = activation.owner?.(scope);
        const preparing = activation.place(scope, execution);
        const id = await (execution?.wait?.(preparing) ?? preparing);
        const target = this.#namedTarget(id, !!execution?.requireNativeReady);
        return owner ? { ...target, executionOwner: owner } : target;
      },
      prepareSessionTarget: async (id, execution) => {
        while (this.migrating.isMigrating(id)) {
          const waiting = this.migrating.wait(id, execution?.signal);
          await (execution?.wait?.(waiting) ?? waiting);
        }
        const sessions = this.#sessions;
        const lookup = sessions?.ownership.get(id);
        const owner = execution?.instanceID ?? lookup;
        if (lookup && owner !== lookup) foreignSession();
        if (owner && !execution?.instanceID) {
          await execution?.pinInstance?.(owner);
        }
        if (owner && sessions?.activation) {
          const preparing = sessions.activation.resume(owner, execution);
          await (execution?.wait?.(preparing) ?? preparing);
        }
        const target = this.#target(id, !!execution?.requireNativeReady);
        const ownerKind = sessions?.ownership.placement(id);
        return ownerKind ? { ...target, executionOwner: ownerKind } : target;
      },
      instanceTarget: (id) => this.#namedTarget(id),
      instanceTargets: () =>
        this.#sessions
          ? [...this.#sessions.instances.values()].map((instance) =>
            this.#instanceTarget(instance)
          )
          : [{
            harness: this.context.harness,
            sessionAdmission: this.sessionAdmission,
          }],
      sessionMetadata: (id) => this.metadata?.(id),
      sessionDirectories: (ids, signal) => this.#directories(ids, signal),
      sessionDirectory: async (id) => (await this.#directories([id]))[id],
    };
  }
  bindSessions(
    instances: InstanceRegistry,
    ownership: OwnershipMap,
    placement?: Pick<PlacementResolver, "resolve">,
    activation?: PlacementActivation,
  ): void {
    if (
      this.#sessions?.instances === instances &&
      this.#sessions.ownership === ownership && !placement
    ) return;
    this.#sessions = {
      instances,
      ownership,
      placement: placement ??
        new PlacementResolver(instances.default.descriptor.id),
      activation,
    };
    this.sessionAdmission = ownership.scope(instances.default.publication());
    this.#stopDefaultUpdates?.();
    this.#stopDefaultUpdates = instances.onAdd((owner) => {
      if (owner === instances.default) {
        this.sessionAdmission = ownership.scope(owner.publication());
      }
    });
    this.#bindReads();
  }
  /** Map resource-only RPCs (e.g. question/form replies) to their session ID. */
  bindResourceSessionResolver(
    resolve: (resource: string) => string | undefined,
  ): () => void {
    this.#resourceSessions.add(resolve);
    return () => this.#resourceSessions.delete(resolve);
  }
  /** Native and prepared-local RPCs touch the native owner and must wait out
   * an active session migration; pure local writes (e.g. PromptLedger outbox
   * enqueue/recall) and local reads remain responsive during migration. */
  shouldParkForMigration(kind?: string): boolean {
    return kind === "native" || kind === "prepared-local";
  }
  resolveSessionID(
    scope: { sessionID?: string; resource?: string },
  ): string | undefined {
    if (scope.sessionID) return scope.sessionID;
    if (!scope.resource) return undefined;
    for (const resolve of this.#resourceSessions) {
      const id = resolve(scope.resource);
      if (id) return id;
    }
    return undefined;
  }
  /** The Session Directory guards every read through `sessionReads`. */
  bindDirectory(directory: SessionDirectory): void {
    if (this.#directory === directory) return;
    this.#directory = directory;
    this.#bindReads();
  }
  #bindReads(): void {
    const sessions = this.#sessions;
    this.#sessionReads = new SessionReads(
      () => ({
        core: this.context.harness.core,
        admission: this.sessionAdmission,
      }),
      sessions?.instances,
      sessions?.ownership,
      this.#directory,
    );
  }
  #namedTarget(id?: string, native = false): SessionTarget {
    const instances = this.#sessions?.instances;
    if (!instances && id === undefined) {
      return {
        harness: this.context.harness,
        sessionAdmission: this.sessionAdmission,
      };
    }
    const instance = id === undefined ? instances?.default : instances?.get(id);
    if (!instance || !native && !instance.serving) {
      rethrowHarnessFailure(
        new OperationFailure(
          native ? "rejected" : "unavailable",
          "instance.unavailable",
          new Error(`Unavailable harness instance: ${id ?? "default"}`),
          { reason: "The requested harness instance is unavailable." },
        ),
        instance?.descriptor.id ?? id,
      );
    }
    return this.#instanceTarget(instance);
  }
  harnessConnected(id: string): boolean {
    return this.#sessions?.instances.get(id)?.connectionState === "connected";
  }
  nativeUnavailable(id: string): OperationFailure | undefined {
    if (!this.#sessions) return;
    const instance = this.#sessions.instances.get(id);
    return instance
      ? instance.nativeUnavailable()
      : new OperationFailure("rejected", "instance.unavailable", undefined, {
        reason: "The requested harness instance is no longer available.",
      });
  }
  #target(id: string, _native = false): SessionTarget {
    if (!this.#sessions) {
      return {
        harness: this.context.harness,
        sessionAdmission: this.sessionAdmission,
      };
    }
    const { instances, ownership } = this.#sessions;
    const resolved = resolveSessionOwner(instances, ownership, id);
    if (resolved.kind === "unavailable") {
      throw unavailableSessionOwner(resolved.owner, resolved.instance, id);
    }
    if (resolved.kind === "unknown") {
      const failure = new HarnessError(
        "session",
        "That session is no longer available.",
      );
      failure.cause = new Error(
        `No available owner has admitted session ${id}`,
      );
      throw failure;
    }
    return this.#instanceTarget(resolved.instance);
  }
  #instanceTarget(instance: InstanceRuntime): SessionTarget {
    const expandable = this.#sessions!.instances.expandable;
    return {
      harness: instance.harness,
      transcript: instance.transcript,
      sessionAdmission: this.#sessions!.ownership.scope(instance.publication()),
      get available() {
        return instance.serving &&
          (!expandable || instance.connectionState === "connected");
      },
      get providerGeneration() {
        return instance.providerGeneration;
      },
      get historyPending() {
        return instance.historyPending;
      },
    };
  }
  async #directories(
    ids: readonly string[],
    signal?: AbortSignal,
    priority: SessionIdentityPriority = "user",
  ): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const unique = [...new Set(ids)];
    if (!unique.length) return {};
    if (this.#sessions) {
      const { instances, ownership } = this.#sessions;
      for (const id of unique) {
        const resolved = resolveSessionOwner(instances, ownership, id);
        if (resolved.kind === "unavailable") {
          throw unavailableSessionOwner(resolved.owner, resolved.instance, id);
        }
        if (resolved.kind === "instance") {
          requireInstanceReadable(resolved.instance, id);
        }
      }
    }
    const rows = await this.#sessionReads.identities(unique, signal, priority);
    signal?.throwIfAborted();
    const result = Object.fromEntries(
      rows.map((row) => [row.id, row.directory]),
    );
    const missing = unique.find((id) => !Object.hasOwn(result, id));
    if (missing !== undefined) {
      const error = new HarnessError(
        "session",
        "That session is no longer available.",
      );
      error.cause = new Error(
        `No authoritative directory for session ${missing}`,
      );
      throw error;
    }
    return result;
  }
  register<M extends RpcMethod, P>(
    method: M,
    definition: RpcDefinition<P, RpcResult<M>>,
  ): void {
    // An absent optional method on a singleton must not reserve its name.
    if (
      !this.#sessions?.instances.expandable &&
      !this.#supports(definition.legacyCapability)
    ) return;
    if (this.#handlers.has(method)) {
      throw new HarnessError("method", `Method already registered: ${method}`);
    }
    const policy = definition.execution as
      | RpcExecutionPolicy<never, unknown>
      | undefined;
    this.#handlers.set(
      method,
      (raw) => {
        const params = definition.params(raw);
        const scope = definition.execution?.scope(params) ?? {};
        return {
          execution: policy,
          scope,
          custody: definition.execution?.custody &&
            (() => definition.execution!.custody!(this.context, params)),
          semanticKey: definition.semanticKey?.(params),
          cancelled: (request) => definition.cancelled?.(params, request),
          run: async (execution, request) => {
            const owner = crypto.randomUUID();
            let finished = false, active = false, waiting = 0;
            const observe = (next: boolean) => {
              if (
                finished || active === next ||
                execution?.admission === "background"
              ) return;
              active = next;
              this.observe?.(owner, next);
            };
            observe(true);
            const isRead = policy?.kind === "read";
            const native = policy?.kind === "native";
            const instances = this.#sessions?.instances;
            const routed = new Map<string, (() => boolean) | undefined>();
            function target(value: SessionTarget) {
              const id = value.sessionAdmission?.instanceID;
              if (id !== undefined && !routed.has(id)) {
                const instance = isRead ? instances?.get(id) : undefined;
                routed.set(id, instance && captureReadConnection(instance));
              }
              return value;
            }
            const wait = async <T>(ready: Promise<T>): Promise<T> => {
              waiting++;
              observe(false);
              try {
                return await (execution?.wait?.(ready) ?? ready);
              } finally {
                if (--waiting === 0 && !execution?.signal.aborted) {
                  observe(true);
                }
              }
            };
            let nativeOwner: InstanceRuntime | undefined;
            let releaseEffect: (() => void) | undefined;
            let fenced = false;
            // The fence and native preflight check the same routed owner.
            const requireNativeReady = async (
              selected?: SessionTarget,
            ): Promise<void> => {
              const sessions = this.#sessions;
              if (!sessions || !execution || fenced) return;
              execution.signal.throwIfAborted();
              const pinned = execution.instanceID;
              const exact = selected?.sessionAdmission?.instanceID ??
                (routed.size === 1 ? routed.keys().next().value : undefined);
              if (pinned && exact && pinned !== exact) foreignSession();
              if (!pinned && !exact && routed.size > 1) {
                throw new Error("Native effect did not select an instance");
              }
              const id = pinned ?? exact ??
                sessions.instances.default.descriptor.id;
              const sessionID = execution.admittedCustody?.scope_session ??
                scope.sessionID;
              const instance = sessions.instances.get(id);
              if (!instance) {
                throw unavailableSessionOwner(id, instance, sessionID);
              }
              if (nativeOwner && nativeOwner !== instance) {
                foreignSession();
              }
              nativeOwner = instance;
              const sessionOwner = sessionID === undefined
                ? undefined
                : sessions.ownership.get(sessionID);
              if (sessionOwner && sessionOwner !== id) foreignSession();
              await execution.pinInstance?.(id);
              execution.signal.throwIfAborted();
              const failure = instance.nativeUnavailable();
              if (failure) throw failure;
              if (!instance.nativeReady) throw new NativeReadinessPending(id);
              if (selected?.sessionAdmission) {
                assertPublicationActive(selected.sessionAdmission, sessionID);
              }
            };
            async function fence(): Promise<void> {
              await execution!.beforeEffect();
              fenced = true;
            }
            const scoped = execution
              ? {
                ...execution,
                get instanceID() {
                  return execution.instanceID;
                },
                ...(native && {
                  requireNativeReady,
                  beforeExternalEffect: fence,
                  async beforeEffect() {
                    await requireNativeReady();
                    await fence();
                    if (nativeOwner?.container && !releaseEffect) {
                      releaseEffect = nativeOwner.trackNativeEffect(
                        owner,
                        execution.admittedCustody?.scope_session ??
                          scope.sessionID,
                      );
                    }
                  },
                }),
                progress: (
                  value: Parameters<RequestExecution["progress"]>[0],
                ) => {
                  observe(value.phase === "running");
                  execution.progress(value);
                },
                wait,
              }
              : undefined;
            try {
              const migratingSession = this.shouldParkForMigration(
                  definition.execution?.kind,
                )
                ? this.resolveSessionID(scope)
                : undefined;
              while (
                migratingSession &&
                this.migrating.isMigrating(migratingSession)
              ) {
                const signal = scoped?.signal ?? request?.signal;
                await wait(this.migrating.wait(migratingSession, signal));
              }
              const result = definition.handler({
                ...this.context,
                request,
                execution: scoped,
                sessionTarget: (id) =>
                  target(this.#target(id, native && !!scoped)),
                instanceTarget: (id) =>
                  target(this.#namedTarget(id, native && !!scoped)),
                instanceTargets: () =>
                  native
                    ? this.context.instanceTargets()
                    : this.context.instanceTargets().map(target),
                placedTarget: (scope, ex) =>
                  target(this.context.placedTarget(scope, ex)),
                preparePlacedTarget: async (scope, ex) =>
                  target(await this.context.preparePlacedTarget!(scope, ex)),
                prepareSessionTarget: async (id, ex) =>
                  target(await this.context.prepareSessionTarget!(id, ex)),
                sessionDirectories: (ids, signal) => {
                  if (ids.length && policy?.kind === "local") {
                    throw new Error(
                      "Local execution cannot resolve native identities",
                    );
                  }
                  const priority: SessionIdentityPriority =
                    scoped?.admission === "background" ? "background" : "user";
                  const ready = this.#directories(
                    ids,
                    signal ?? scoped?.signal ?? request?.signal,
                    priority,
                  );
                  return scoped?.wait?.(ready) ?? ready;
                },
                sessionDirectory: async (id) => {
                  if (policy?.kind === "local") {
                    throw new Error(
                      "Local execution cannot resolve native identities",
                    );
                  }
                  const priority: SessionIdentityPriority =
                    scoped?.admission === "background" ? "background" : "user";
                  const ready = this.#directories(
                    [id],
                    scoped?.signal ?? request?.signal,
                    priority,
                  );
                  return (await (scoped?.wait?.(ready) ?? ready))[id];
                },
              }, params);
              // Read ownership ends at the returned promise: synchronous work
              // above was observed, but waiting for the reader is not pressure.
              return await (scoped && isRead
                ? scoped.wait(Promise.resolve(result))
                : result);
            } catch (cause) {
              const id = routed.size === 1
                ? routed.keys().next().value
                : routed.size === 0
                ? scoped?.instanceID ?? instances?.default.descriptor.id
                : undefined;
              rethrowHarnessFailure(
                scoped && isRead && id !== undefined
                  ? readHarnessFailure(cause, scoped.signal, routed.get(id))
                  : cause,
                id,
              );
            } finally {
              releaseEffect?.();
              observe(false);
              finished = true;
            }
          },
        };
      },
    );
    if (policy) this.#policies.set(method, policy);
    if (definition.legacyCapability) {
      this.#legacyCapabilities.set(method, definition.legacyCapability);
    }
  }
  policy(
    method: string,
  ): RpcExecutionPolicy<never, unknown> | undefined {
    return this.#policies.get(method);
  }
  admissionPolicy(
    method: string,
  ): RpcExecutionPolicy<never, unknown> | undefined {
    return this.#available(method) ? this.policy(method) : undefined;
  }
  methods(): string[] {
    return [...this.#handlers.keys()].filter((method) =>
      this.#available(method)
    );
  }
  #available(method: string): boolean {
    return this.#supports(this.#legacyCapabilities.get(method));
  }
  #supports(capability?: CapabilityName): boolean {
    return !capability || (this.#sessions?.instances.size ?? 1) > 1 ||
      this.capabilities.has(capability) ||
      !!this.context.harness.capabilities[capability];
  }
  prepare(method: string, value: unknown): PreparedRequest {
    const params = object(value);
    const prepare = this.#handlers.get(method);
    if (!prepare || !this.#available(method)) {
      throw new HarnessError("method", `Unknown method: ${method}`);
    }
    return prepare(params);
  }
  async dispatch(
    method: string,
    value: unknown,
    request?: RequestLifetime,
    execution?: { signal: AbortSignal },
  ): Promise<unknown> {
    const prepared = this.prepare(method, value);
    return await prepared.run(
      execution
        ? {
          ...execution,
          key: {
            clientID: "standalone",
            key: crypto.randomUUID(),
            window: "standalone",
          },
          progress() {},
          beforeEffect: () => Promise.resolve(),
          checkpoint: () => Promise.resolve(),
          local: (run) => this.context.directStore().write(run),
        }
        : undefined,
      request,
    );
  }
}

/** Whether a session directory lookup failed because the session is gone. */
export function isMissingSessionError(error: unknown): boolean {
  return error instanceof HarnessError && error.code === "session";
}

/** Resolve an authoritative session directory, returning undefined when gone. */
export async function optionalSessionDirectory(
  ctx: Pick<RpcContext, "sessionDirectory">,
  id: string,
): Promise<string | undefined> {
  try {
    return await ctx.sessionDirectory(id);
  } catch (error) {
    if (isMissingSessionError(error)) return undefined;
    throw error;
  }
}
