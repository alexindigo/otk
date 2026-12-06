// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { OtkDb } from "@otk/store";
import type {
  CapabilityName,
  ExecutionOwner,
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
import type { OwnershipMap, SessionAdmission } from "../index/ownership.ts";
import { SessionReads } from "../index/session-reads.ts";
import { PlacementResolver, type PlacementScope } from "../placement.ts";
import { OperationFailure } from "@otk/protocol";
import {
  captureReadConnection,
  readHarnessFailure,
  rethrowHarnessFailure,
} from "../requests/harness-failure.ts";
import {
  type InstanceRegistry,
  type InstanceRuntime,
  resolveSessionInstance,
} from "../instances.ts";

interface PlacementActivation {
  place(scope: PlacementScope, execution?: RequestExecution): Promise<string>;
  resume(id: string, execution?: RequestExecution): Promise<void>;
  owner?(scope: PlacementScope): ExecutionOwner | undefined;
}

export interface SessionTarget {
  readonly harness: Harness;
  readonly sessionAdmission?: SessionAdmission;
  readonly providerGeneration?: string;
  readonly available?: boolean;
  readonly executionOwner?: ExecutionOwner;
}

/** Shared resources; features own their validation and operation handlers. */
export interface RpcContext {
  harness: Harness;
  store: OtkDb;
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
  #handlers = new Map<
    string,
    (p: Record<string, unknown>) => PreparedRequest
  >();
  readonly context: RpcContext;
  sessionAdmission?: SessionAdmission;
  #sessionReads: SessionReads;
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
    store: OtkDb,
    readonly observe?: (owner: string, active: boolean) => void,
    readonly metadata?: (sessionID: string) => IndexMetadata | undefined,
  ) {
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
      store,
      sessionTarget: (id) => this.#target(id),
      placedTarget: (scope, execution) => {
        const id = execution?.instanceID ??
          this.#sessions?.placement.resolve(scope);
        if (id && !execution?.instanceID) execution?.pinInstance?.(id);
        return this.#namedTarget(id);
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
        if (!activation) return this.context.placedTarget(scope, execution);
        const owner = activation.owner?.(scope);
        const preparing = activation.place(scope, execution);
        const id = await (execution?.wait?.(preparing) ?? preparing);
        const target = this.#namedTarget(id);
        return owner ? { ...target, executionOwner: owner } : target;
      },
      prepareSessionTarget: async (id, execution) => {
        const sessions = this.#sessions;
        const owner = execution?.instanceID ?? sessions?.ownership.get(id);
        if (owner && sessions?.activation) {
          if (!execution?.instanceID) execution?.pinInstance?.(owner);
          const preparing = sessions.activation.resume(owner, execution);
          await (execution?.wait?.(preparing) ?? preparing);
        }
        const target = this.#target(id);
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
    this.#sessionReads = new SessionReads(
      () => ({
        core: this.context.harness.core,
        admission: this.sessionAdmission,
      }),
      instances,
      ownership,
    );
  }
  #namedTarget(id?: string): SessionTarget {
    const instances = this.#sessions?.instances;
    if (!instances && id === undefined) {
      return {
        harness: this.context.harness,
        sessionAdmission: this.sessionAdmission,
      };
    }
    const instance = id === undefined ? instances?.default : instances?.get(id);
    if (!instance?.serving) {
      rethrowHarnessFailure(
        new OperationFailure(
          "unavailable",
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
  #target(id: string): SessionTarget {
    if (!this.#sessions) {
      return {
        harness: this.context.harness,
        sessionAdmission: this.sessionAdmission,
      };
    }
    const { instances, ownership } = this.#sessions;
    const instance = resolveSessionInstance(instances, ownership, id);
    if (!instance?.publication().active()) {
      const failure = new HarnessError(
        "session",
        "That session is no longer available.",
      );
      failure.cause = new Error(
        `No available owner has admitted session ${id}`,
      );
      throw failure;
    }
    return this.#instanceTarget(instance);
  }
  #instanceTarget(instance: InstanceRuntime): SessionTarget {
    const expandable = this.#sessions!.instances.expandable;
    return {
      harness: instance.harness,
      sessionAdmission: this.#sessions!.ownership.scope(instance.publication()),
      get available() {
        return instance.serving &&
          (!expandable || instance.connectionState === "connected");
      },
      get providerGeneration() {
        return instance.providerGeneration;
      },
    };
  }
  async #directories(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const unique = [...new Set(ids)];
    if (!unique.length) return {};
    const rows = await this.#sessionReads.identities(unique, signal);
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
    this.#handlers.set(
      method,
      (raw) => {
        const params = definition.params(raw);
        return {
          execution: definition.execution,
          scope: definition.execution?.scope(params) ?? {},
          cancelled: (request) => definition.cancelled?.(params, request),
          run: async (execution, request) => {
            const owner = crypto.randomUUID();
            let finished = false, active = false, waiting = 0;
            const observe = (next: boolean) => {
              if (finished || active === next) return;
              active = next;
              this.observe?.(owner, next);
            };
            observe(true);
            const scoped = execution
              ? {
                ...execution,
                get instanceID() {
                  return execution.instanceID;
                },
                progress: (
                  value: Parameters<RequestExecution["progress"]>[0],
                ) => {
                  observe(value.phase === "running");
                  execution.progress(value);
                },
                wait: async <T>(ready: Promise<T>): Promise<T> => {
                  waiting++;
                  observe(false);
                  try {
                    return await (execution.wait?.(ready) ?? ready);
                  } finally {
                    if (--waiting === 0 && !execution.signal.aborted) {
                      observe(
                        true,
                      );
                    }
                  }
                },
              }
              : undefined;
            const isRead = definition.execution?.kind === "read";
            const routed = new Map<string, (() => boolean) | undefined>();
            function target(value: SessionTarget) {
              const id = value.sessionAdmission?.instanceID;
              if (id !== undefined && !routed.has(id)) {
                const instance = isRead ? instances?.get(id) : undefined;
                routed.set(id, instance && captureReadConnection(instance));
              }
              return value;
            }
            const instances = this.#sessions?.instances;
            try {
              const result = definition.handler({
                ...this.context,
                request,
                execution: scoped,
                sessionTarget: (id) => target(this.context.sessionTarget(id)),
                instanceTarget: (id) => target(this.context.instanceTarget(id)),
                instanceTargets: () =>
                  this.context.instanceTargets().map(target),
                placedTarget: (scope, ex) =>
                  target(this.context.placedTarget(scope, ex)),
                preparePlacedTarget: async (scope, ex) =>
                  target(await this.context.preparePlacedTarget!(scope, ex)),
                prepareSessionTarget: async (id, ex) =>
                  target(await this.context.prepareSessionTarget!(id, ex)),
                sessionDirectories: (ids, signal) => {
                  if (ids.length && definition.execution?.kind === "local") {
                    throw new Error(
                      "Local execution cannot resolve native identities",
                    );
                  }
                  const ready = this.#directories(
                    ids,
                    signal ?? scoped?.signal ?? request?.signal,
                  );
                  return scoped?.wait?.(ready) ?? ready;
                },
                sessionDirectory: async (id) => {
                  if (definition.execution?.kind === "local") {
                    throw new Error(
                      "Local execution cannot resolve native identities",
                    );
                  }
                  const ready = this.#directories(
                    [id],
                    scoped?.signal ?? request?.signal,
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
              observe(false);
              finished = true;
            }
          },
        };
      },
    );
    if (definition.execution) this.#policies.set(method, definition.execution);
    if (definition.legacyCapability) {
      this.#legacyCapabilities.set(method, definition.legacyCapability);
    }
  }
  policy(method: string): RpcExecutionPolicy<never, unknown> | undefined {
    return this.#policies.get(method);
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
          local: (run) => this.context.store.write(run),
        }
        : undefined,
      request,
    );
  }
}
