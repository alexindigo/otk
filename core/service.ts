// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import {
  type OtkDb,
  type Prefs,
  Requests,
  type SavedBranches,
  SessionOwners,
  StorageFailure,
} from "@otk/store";
import {
  type DiagnosticSink,
  type HarnessState,
  type Preferences,
  StoppedError,
} from "@otk/protocol";
import { AuthState } from "./auth/state.ts";
import type { ServiceConfig } from "./config/schema.ts";
import { IndexStore } from "./index/store.ts";
import { OwnershipMap } from "./index/ownership.ts";
import { qualifyContent } from "./index/session-history.ts";
import { Connections } from "./ws/connections.ts";
import type { ConnectionRequests, FrameSource } from "./ws/connections.ts";
import type { RpcRegistry } from "./ws/registry.ts";
import { bind, stopHttpServer } from "./http/server.ts";
import { servedBuild } from "./http/served-build.ts";
import { diagnosticsLog } from "./diagnostics-log.ts";
import { operationDiagnostic, publicFailure } from "./requests/failures.ts";
import type { SectionObserver } from "./diagnostics.ts";
import {
  type MigratingSessions,
  RequestCoordinator,
} from "./requests/coordinator.ts";
import { BootstrapRequests } from "./http/bootstrap.ts";
import { clientRequestPolicy, resolveServerName } from "./config/schema.ts";
import { StorageFeature } from "./features/storage.ts";
import { StorageRequests } from "./requests/storage.ts";
import type { TerminalSockets } from "./terminals/mux.ts";
import type { InlineImages } from "./files/inline-images.ts";
import type { LocalFileHttp } from "./files/local-file-http.ts";
import type { PluginAssetsHttp } from "./plugins/assets.ts";
import type { InstanceRegistry, InstanceRuntime } from "./instances.ts";
import type { RequestHandles } from "./features/request-handles.ts";
import type { PageSeed } from "./http/static.ts";
import type { HeldTranscriptWindow } from "./features/held-transcripts.ts";
import type { HelperStartLabels } from "./features/helper-start-labels.ts";
import {
  type CollapsedPartCache,
  type DeliverBodiesOptions,
  withMessageOrigin,
} from "./features/message-bodies.ts";
import type { WebSocketPeerTransport } from "./peers/websocket.ts";
import type { StartupPhase } from "./startup-phases.ts";
import { publishAfterJoin } from "./ready-join.ts";
import { heldOperation, rawHeldContent } from "./held-transcript-input.ts";

export const PRE_READY_UNSEEN_LIMIT = 256;

/** Single connection-edge publisher: per-instance state, stale project
 * authority, default projection, and native-ready milestone stay in lockstep. */
export function publishInstanceConnection(
  index: Pick<IndexStore, "defaultInstance" | "projectAuthority">,
  connections:
    & Pick<Connections, "connection">
    & Partial<Pick<Connections, "instanceConnection">>,
  instanceID: string,
  state: HarnessState,
  phase?: StartupPhase,
): void {
  connections.instanceConnection?.(instanceID, state);
  if (state !== "connected") index.projectAuthority("stale", instanceID);
  if (index.defaultInstance === instanceID) connections.connection(state);
  if (state === "connected" && index.defaultInstance === instanceID) {
    phase?.("native-ready");
  }
}

/** Isolate a default-instance startup failure when secondary instances are
 * present and service shutdown was not requested, keeping the already-listening
 * HTTP server and healthy secondary instances serving. */
export function shouldIsolateDefaultStartupFailure(
  instanceCount: number,
  stopping: boolean,
  signalAborted: boolean,
): boolean {
  return instanceCount > 1 && !stopping && !signalAborted;
}

/** Run a settle callback at most once while its connection edge is still current. */
export function createEdgeSettler(
  current: () => boolean,
  onSettle: () => void,
): () => void {
  let settled = false;
  return () => {
    if (settled || !current()) return;
    settled = true;
    onSettle();
  };
}

/** Bound pre-ready unseen restoration so Send-ready never stalls on thousands of
 * legacy rows while small/active sets still join before native-ready. */
export function splitRestoreUnseenBatch(
  ids: readonly string[],
  limit = PRE_READY_UNSEEN_LIMIT,
): { immediate: string[]; deferred: string[] } {
  if (ids.length <= limit) return { immediate: [...ids], deferred: [] };
  return {
    immediate: ids.slice(0, limit),
    deferred: ids.slice(limit),
  };
}

export interface CoreOptions {
  cfg: ServiceConfig;
  instances: InstanceRegistry;
  store: OtkDb;
  ownership?: OwnershipMap;
  prefs: Prefs<Preferences>;
  rpc: RpcRegistry;
  staticRoot: string;
  pageSeed?: PageSeed;
  index?: IndexStore;
  sources?: readonly FrameSource[];
  requestHandles?: RequestHandles;
  heldTranscripts?: HeldTranscriptWindow;
  savedBranches?: Pick<SavedBranches, "reclaimOneRetired">;
  helperStartLabels?: HelperStartLabels;
  collapsedParts?: CollapsedPartCache;
  originsByMessageIDs?: DeliverBodiesOptions["originsByMessageIDs"];
  hasPendingPrompt?: (sessionID: string) => boolean;
  bindRequestEffects?(coordinator: RequestCoordinator, principal: string): void;
  wakeRequestEffects?(harnessID: string, generation: string): void;
  requestStorageRecovered?(): void;
  projectOrder?: ConnectionRequests["projectOrder"];
  programs?: ConnectionRequests["programs"];
  diagnostics?: SectionObserver;
  diagnostic?: DiagnosticSink;
  signal?: AbortSignal;
  requested?: () => void;
  phase?: StartupPhase;
  prepareInstance?(instance: InstanceRuntime): Promise<void>;
  terminals?: TerminalSockets;
  inlineImages?: InlineImages;
  localFiles?: LocalFileHttp;
  pluginAssets?: PluginAssetsHttp;
  peerTransport?: WebSocketPeerTransport;
  bindInstanceLifecycle?(lifecycle: InstanceLifecycle): void;
  stopInstanceAdmission?(): Promise<void>;
}
export interface InstanceLifecycle {
  attach(instance: InstanceRuntime): Promise<void>;
  detach(instance: InstanceRuntime): Promise<void>;
  publish(instance: InstanceRuntime): void;
  publishRoster(): void;
}
export interface CoreServer {
  server: Deno.HttpServer<Deno.NetAddr>;
  instances: InstanceRegistry;
  /** Compatibility projection of the single instance, not a second owner. */
  backend: Harness;
  index: IndexStore;
  ownership: OwnershipMap;
  migrating: MigratingSessions;
  connections: Connections;
  requests: RequestCoordinator;
  stop(): Promise<void>;
}
/** Bind a publisher's identity and lifetime before handing its sink to native code. */
export function startInstance(
  instance: InstanceRuntime,
  index: IndexStore,
  ownership: OwnershipMap,
  connections:
    & Pick<
      Connections,
      | "broadcast"
      | "content"
      | "publishHarness"
      | "connection"
      | "transcriptInvalidated"
    >
    & Partial<Pick<Connections, "instanceConnection">>,
  sources: readonly FrameSource[] = [],
  allowUnownedRetained = false,
  requestHandles?: RequestHandles,
  requests?:
    & Pick<RequestCoordinator, "wake" | "wakeReadable">
    & Partial<Pick<RequestCoordinator, "settleNativeUnavailable">>,
  held?: HeldTranscriptWindow,
  phase?: StartupPhase,
  originsByMessageIDs?: CoreOptions["originsByMessageIDs"],
): Promise<void> {
  const admission = ownership.scope(instance.publication());
  const view = index.scoped(admission);
  const { active, allows, claim, instanceID } = admission;
  const allowRelated = (
    event: import("@otk/protocol").ContentOp,
    sessionID?: string,
  ) => {
    const related = event.op === "task.progress"
      ? event.childSessionID
      : event.op === "permission.upsert" || event.op === "question.upsert"
      ? event.request.sessionID
      : event.op === "form.upsert" && event.request.owner.kind === "session"
      ? event.request.owner.sessionID
      : event.op === "permission.remove" || event.op === "question.remove"
      ? event.sessionID
      : undefined;
    return !related || related === sessionID || allows(related);
  };
  if (held) {
    instance.transcript?.bindRetention((id, input, existing) => {
      if (!active()) return;
      try {
        if (!allowRelated(heldOperation(input))) return;
        if (existing ? admission.owns(id) : claim(id)) {
          held.content({ instanceID, sessionID: id }, input, existing);
        }
      } catch (error) {
        // The store has already reported loss of durable availability. It
        // must not abort a timer, a disconnect or the final browser tail.
        if (!(error instanceof StorageFailure)) throw error;
      }
    });
  }
  const retained = (values: readonly string[]) =>
    [...new Set(values)].filter(
      (id) =>
        admission.owns(id) ||
        allowUnownedRetained && ownership.get(id) === undefined,
    );
  let unseenRestored = false;
  /** Undefined when nothing retained needs restoring, so readiness stays
   * synchronous; otherwise the restoration readiness must join. */
  function restoreUnseen(
    current: () => boolean,
    settleUnseen: () => void,
  ): Promise<void> | undefined {
    const digest = instance.digest?.bridge;
    if (unseenRestored || !digest) return;
    const owners = sources.filter((source) => source.restoreUnseenProjects);
    if (!owners.length) return;
    const ids = retained(
      owners.flatMap((source) => source.retainedTerminals?.() ?? []),
    ).filter((id) => !index.getMetadata(id));
    if (!ids.length) return;
    const signal = instance.publicationSignal;
    const { immediate, deferred } = splitRestoreUnseenBatch(ids);
    const applyBatch = async (
      batch: readonly string[],
      priority: "user" | "background",
    ) => {
      const rows = await digest.read("identity.batch", {
        ids: [...batch],
        persistedFirst: true,
      }, {
        owner: `unseen-projects:${instanceID}`,
        priority,
        signal,
      });
      for (const source of owners) {
        if (!current() || signal.aborted) return;
        await source.restoreUnseenProjects!(instanceID, rows, current);
      }
    };
    return (async () => {
      try {
        await applyBatch(immediate, "user");
      } catch (error) {
        if (!signal.aborted) settleUnseen();
        throw error;
      }
      if (!current() || signal.aborted) return;
      if (!deferred.length) {
        unseenRestored = current();
        if (unseenRestored) settleUnseen();
        return;
      }
      // Continue hydrating remaining historical rows after Send-ready without
      // holding publishConnection("connected").
      void (async () => {
        try {
          for (
            let offset = 0;
            offset < deferred.length;
            offset += PRE_READY_UNSEEN_LIMIT
          ) {
            if (!current() || signal.aborted) return;
            const chunk = deferred
              .slice(offset, offset + PRE_READY_UNSEEN_LIMIT)
              .filter((id) => !index.getMetadata(id));
            if (!chunk.length) continue;
            await applyBatch(chunk, "background");
          }
          if (current() && !signal.aborted) unseenRestored = true;
        } finally {
          if (!signal.aborted) settleUnseen();
        }
      })().catch(() => {});
    })();
  }
  let connectionEdge = 0;
  /** Browsers, startup phases and the per-instance state see the edge. */
  function publishConnection(state: HarnessState): void {
    publishInstanceConnection(index, connections, instanceID, state, phase);
  }
  let authoritySupplied = false;
  const wakeWhenReadable = () => {
    if (instance.readable) {
      requests?.wakeReadable(instanceID, instance.providerGeneration);
    }
  };
  const wakeWhenReady = () => {
    if (instance.nativeReady) {
      requests?.wake(instanceID, instance.providerGeneration);
    }
  };
  const emitContent: HarnessSink["content"] = (id, event, clock) => {
    if (originsByMessageIDs) {
      event = withMessageOrigin(event, originsByMessageIDs);
    }
    for (const source of sources) source.content?.(id, event);
    connections.content(
      id,
      qualifyContent(
        instanceID,
        requestHandles?.content(admission, event) ?? event,
      ),
      clock,
    );
  };
  function retainStandalone(
    id: string,
    event: Parameters<HarnessSink["content"]>[1],
  ) {
    if (!held || instance.transcript || event.op === "part.blocks") return;
    const input = rawHeldContent(event);
    if (input) held.content({ instanceID, sessionID: id }, input);
  }
  const sink: Omit<HarnessSink, "index" | "retainedSessions"> = {
    retainedTerminalSessions(candidates) {
      return retained(
        sources.flatMap((source) =>
          source.retainedTerminals?.(candidates) ?? []
        ),
      );
    },
    error: (value) => {
      if (active()) connections.broadcast({ t: "error", ...value });
    },
    capabilitiesChanged: () => {
      if (active()) connections.publishHarness(instanceID);
    },
    connection: function connection(state, problem) {
      if (!active()) return;
      const edge = ++connectionEdge;
      instance.connectionProblem = problem;
      instance.connectionState = state;
      wakeWhenReadable();
      if (state !== "connected") {
        unseenRestored = false;
        publishConnection(state);
        if (state === "unavailable") {
          requests?.settleNativeUnavailable?.(instanceID);
        }
      } else {
        // Retained unseen summaries are part of the ready cut: their native
        // restoration reads join before readiness is published, not after.
        const current = () =>
          active() && edge === connectionEdge &&
          instance.connectionState === "connected";
        const settleUnseen = createEdgeSettler(current, () => {
          for (const source of sources) source.unseenRestored?.(instanceID);
        });
        const restore = restoreUnseen(current, settleUnseen);
        void publishAfterJoin(
          restore,
          current,
          () => {
            if (!restore) settleUnseen();
            publishConnection(state);
          },
        );
      }
      wakeWhenReady();
    },
    projectAuthority: (value) => {
      if (!active()) return;
      authoritySupplied = true;
      index.projectAuthority(value, instanceID);
    },
    projectDirectoryAuthority: function projectDirectoryAuthority(
      directory,
      authority,
    ) {
      if (active()) {
        index.projectDirectoryAuthority(directory, authority, instanceID);
      }
    },
    projectSeeds: (values, current = () => true) => {
      return index.projectSeeds(
        values,
        instanceID,
        () => active() && current(),
      );
    },
    projectMetadata: (project, source) =>
      active() && index.projectMetadata(project, source, instanceID),
    indexReset: (rows) => view.resetMetadata(rows),
    indexUpsert: (row) => view.upsertMetadata(row),
    indexRemove: (id) => view.remove(id),
    content: (id, event, clock) => {
      if (!active()) return;
      if (allowRelated(event, id) && claim(id)) {
        // Standalone producers can supply full native records directly. Even
        // there, neither a numbered suffix nor its projected part is a body.
        retainStandalone(id, event);
        emitContent(id, event, clock);
      }
    },
    heldContent: (id, event) => {
      if (!held || !active() || !allowRelated(event) || !admission.owns(id)) {
        return;
      }
      if (instance.transcript) instance.transcript.retain(id, event);
      else {
        const input = rawHeldContent(event);
        if (input) held.content({ instanceID, sessionID: id }, input, true);
      }
    },
    heldRepair: (id, target) => {
      if (active() && admission.owns(id)) {
        held?.invalidate({ instanceID, sessionID: id }, target);
      }
    },
    historyStarted: () => {
      if (active()) {
        instance.historyStarted();
        for (const source of sources) source.historyStarted?.(instanceID);
      }
    },
    bootstrapComplete: () => {
      if (!active()) return;
      const wasPending = instance.historyPending;
      instance.inventoryComplete();
      if (!authoritySupplied) index.projectAuthority("current", instanceID);
      if (wasPending) {
        connections.publishHarness(instanceID);
        if (index.defaultInstance === instanceID) phase?.("history-complete");
      }
      connections.broadcast({ t: "bootstrap.complete" });
      for (const source of sources) source.bootstrapComplete?.(instanceID);
    },
    invalidate: (value) => {
      if (active()) connections.transcriptInvalidated(admission, value);
    },
  };
  return instance.start({
    index: view,
    get retainedSessions() {
      return retained(sources.flatMap((source) => source.retained?.() ?? []));
    },
    ...sink,
  }).then(wakeWhenReady);
}
/** Takes ownership of the instance resources, sources and store on entry, even if startup fails. */
export async function startCore(options: CoreOptions): Promise<CoreServer> {
  const { cfg, instances, store, prefs, rpc, staticRoot } = options;
  const instance = instances.default;
  const sources = [...options.sources ?? []];
  let requests: RequestCoordinator | undefined;
  let bootstrap: BootstrapRequests | undefined;
  let maintenance: ReturnType<typeof setInterval> | undefined;
  let connections: Connections | undefined,
    server: Deno.HttpServer<Deno.NetAddr> | undefined;
  const serverAbort = new AbortController();
  let stopping: Promise<void> | undefined;
  const starts = new Map<InstanceRuntime, Promise<void>>();
  const stop = (): Promise<void> => {
    for (const owner of instances.values()) owner.retirePublications();
    return stopping ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      clearInterval(maintenance);
      const attempt = async (release: () => unknown) => {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      };
      if (connections) await attempt(() => connections!.closeAsync());
      else {
        await Promise.all(
          sources.map((source) => attempt(() => source.close?.())),
        );
      }
      // Cancel and join in-flight profile materialization before taking the
      // final registry snapshot. Registered native lifetimes detach below.
      await attempt(() => options.stopInstanceAdmission?.());
      await attempt(() => requests?.stop());
      if (bootstrap) await attempt(() => bootstrap!.stop());
      await Promise.all(
        [...instances.values()].map((owner) => attempt(() => owner.stop())),
      );
      // Retire the adapters first so a bootstrap waiting on native I/O can return.
      await Promise.allSettled(starts.values());
      if (server) await attempt(() => stopHttpServer(server!, serverAbort));
      await attempt(() => store.close());
      if (errors.length) {
        throw new AggregateError(errors, "Service cleanup failed");
      }
    });
  };
  const cancelled = () => {
    void stop().catch(() => {});
  };
  const check = () => {
    if (options.signal?.aborted) {
      throw new StoppedError("Service startup stopped");
    }
  };
  options.signal?.addEventListener("abort", cancelled, { once: true });
  try {
    const backend = instance.harness;
    const diagnostic = options.diagnostic ?? diagnosticsLog(cfg.log.level);
    const index = options.index ?? new IndexStore();
    const ownership = options.ownership ??
      new OwnershipMap(new SessionOwners(store), diagnostic);
    index.bindProjectOwners(ownership, instance.descriptor.id);
    const stopTranscriptObservation = index.observe(
      function observeTranscriptTerminal(entry, previous) {
        const held = options.heldTranscripts;
        const deleted = !!entry.deleted;
        const deletionChanged = deleted !== !!previous?.deleted;
        const idle = !deleted && previous && !previous.deleted &&
          entry.status === "idle" && entry.activityAuthority === "current" &&
          (previous.status !== "idle" ||
            previous.activityAuthority !== "current");
        const terminal = deleted && deletionChanged
          ? "deleted"
          : idle
          ? "idle"
          : undefined;
        // An accepted live row is also native evidence that the session
        // exists: it reopens a session native had called missing.
        const reopened = !!held && !deleted && !deletionChanged &&
          held.directory.isMissing(entry.id);
        if (!terminal && (!held || !deletionChanged) && !reopened) return;
        const instanceID = ownership.get(entry.id);
        if (instanceID === undefined) return;
        // Number the last trusted text before deleting the held copy or
        // allowing the index to enqueue the accepted terminal change.
        if (
          terminal && (entry.owner === undefined || entry.owner === instanceID)
        ) {
          instances.get(instanceID)?.observeSessionTerminal(entry.id, terminal);
        }
        if (held && deletionChanged) {
          const key = { instanceID, sessionID: entry.id };
          if (deleted) held.store.purge(key);
          else held.directory.accept(key, false);
        } else if (held && reopened) {
          held.directory.found({ instanceID, sessionID: entry.id });
        }
      },
    );
    sources.push({ listen: () => () => {}, close: stopTranscriptObservation });
    rpc.bindSessions(instances, ownership);
    if (options.requestHandles) {
      const handles = options.requestHandles;
      const stopHandles = rpc.bindResourceSessionResolver((resource) =>
        handles.sessionFor(resource)
      );
      sources.push({ listen: () => () => {}, close: stopHandles });
    }
    if (options.heldTranscripts) {
      rpc.bindDirectory(options.heldTranscripts.directory);
    }
    const coordinator = requests = new RequestCoordinator({
      registry: rpc,
      receipts: new StorageRequests(new Requests(store)),
      policy: cfg.requests,
      log: diagnostic,
      diagnostic: (id, cause, method) =>
        operationDiagnostic(diagnostic, method ?? "request", id, cause),
    });
    sources.push(
      new StorageFeature(
        store.availability,
        cfg.requests.livenessms,
        () => {
          // These facts reached the index before a store-backed observer failed.
          // Replay its ordinary projection boundary without inventing inventory.
          index.resetMetadata(
            index.snapshotEntries().map(({ digest: _digest, ...metadata }) =>
              metadata
            ),
          );
        },
        () => {
          coordinator.storageRecovered();
          options.requestStorageRecovered?.();
        },
      ),
    );
    const identity = {
      build: await servedBuild(staticRoot),
      instance: crypto.randomUUID(),
    };
    const resolvedName = resolveServerName(cfg.server.name);
    const serverIdentity = {
      ...identity,
      ...(resolvedName.name ? { name: resolvedName.name } : {}),
      ...(resolvedName.name && resolvedName.configured
        ? { nameConfigured: true as const }
        : {}),
    };
    check();
    const listener = bind(
      cfg,
      serverAbort.signal,
      diagnostic,
      options.requested,
    );
    server = listener.server;
    options.phase?.("port-bound");
    const auth = new AuthState(cfg, server.addr.port);
    const transport = connections = new Connections(
      backend,
      index,
      cfg.harness.url,
      prefs,
      rpc,
      cfg.messages,
      {
        coordinator,
        diagnostic: (operation, id, cause) =>
          operationDiagnostic(diagnostic, operation, id, cause),
        server: serverIdentity,
        identity: () => cfg.auth.username.toLowerCase() || "local",
        policy: clientRequestPolicy(cfg),
        helloms: cfg.connection.helloms,
        attachments: cfg.attachments,
        hydrationSettings: cfg.hydration,
        requested: options.requested,
        phase: options.phase,
        projectOrder: options.projectOrder,
        programs: options.programs,
      },
      sources,
      options.diagnostics,
      options.helperStartLabels,
      options.originsByMessageIDs,
      options.collapsedParts,
      options.hasPendingPrompt,
    );
    const stopTransfer = ownership.observeTransfer(
      (ids, fromInstance, toInstance) => {
        index.transferOwner(ids, fromInstance, toInstance);
        transport.transferSessionOwner(ids, fromInstance, toInstance);
      },
    );
    sources.push({ listen: () => () => {}, close: stopTransfer });
    const readiness:
      & Pick<RequestCoordinator, "wake" | "wakeReadable">
      & Partial<Pick<RequestCoordinator, "settleNativeUnavailable">> = {
        wakeReadable(harnessID, generation) {
          coordinator.wakeReadable(harnessID, generation);
        },
        wake(harnessID, generation) {
          coordinator.wake(harnessID, generation);
          options.wakeRequestEffects?.(harnessID, generation);
        },
        settleNativeUnavailable(harnessID) {
          coordinator.settleNativeUnavailable(harnessID);
        },
      };
    const retireFailedInstance = async (
      owner: InstanceRuntime,
      cause: unknown,
      operation: "instance.attach" | "instance.start",
      actionLabel: string,
    ): Promise<void> => {
      const id = owner.descriptor.id;
      const failure = publicFailure(
        cause,
        (key, error) => operationDiagnostic(diagnostic, operation, key, error),
        { actionLabel },
      );
      if (owner.container) {
        owner.container = { ...owner.container, status: "error", failure };
      }
      owner.connectionProblem = {
        code: failure.code,
        text: failure.facts?.reason ??
          "The execution instance failed to start.",
      };
      owner.retirePublications();
      transport.retireInstanceSubscriptions(owner);
      if (instances.get(id) === owner) {
        publishInstanceConnection(index, transport, id, "unavailable");
        coordinator.settleNativeUnavailable(id);
      }
      await owner.stop().catch((error) =>
        operationDiagnostic(
          diagnostic,
          "instance.detach",
          crypto.randomUUID(),
          error,
        )
      );
      transport.publishRoster();
    };
    const attach = (owner: InstanceRuntime): Promise<void> => {
      const existing = starts.get(owner);
      if (existing) return existing;
      if (stopping) {
        return Promise.reject(new StoppedError("Instance admission stopped"));
      }
      const id = owner.descriptor.id;
      if (instances.default === owner) {
        publishInstanceConnection(index, transport, id, "connecting");
      }
      transport.publishRoster();
      const starting = Promise.resolve().then(async () => {
        if (stopping || owner.publicationSignal.aborted) return;
        await options.prepareInstance?.(owner);
        if (stopping || owner.publicationSignal.aborted) return;
        if (instances.default !== owner) {
          publishInstanceConnection(index, transport, id, "connecting");
        }
        return startInstance(
          owner,
          index,
          ownership,
          transport,
          sources,
          false,
          options.requestHandles,
          readiness,
          options.heldTranscripts,
          options.phase,
          options.originsByMessageIDs,
        );
      }).catch(async (cause) => {
        if (stopping || owner.publicationSignal.aborted) return;
        await retireFailedInstance(
          owner,
          cause,
          "instance.attach",
          "Attaching execution instance",
        );
      });
      starts.set(owner, starting);
      return starting;
    };
    const detach = async (owner: InstanceRuntime): Promise<void> => {
      const id = owner.descriptor.id;
      owner.retirePublications();
      transport.retireInstanceSubscriptions(owner);
      if (instances.get(id) === owner) {
        publishInstanceConnection(index, transport, id, "unavailable");
        coordinator.settleNativeUnavailable(id);
      }
      index.evictInstance((session) => ownership.get(session) === id, id);
      await owner.stop().catch((error) =>
        operationDiagnostic(
          diagnostic,
          "instance.detach",
          crypto.randomUUID(),
          error,
        )
      );
      await starts.get(owner);
      starts.delete(owner);
      if (instances.get(id) === owner && instances.default !== owner) {
        instances.remove(id);
      }
      transport.publishRoster();
    };
    options.bindInstanceLifecycle?.({
      attach,
      detach,
      publishRoster: () => transport.publishRoster(),
      publish: (owner) => {
        const id = owner.descriptor.id;
        transport.publishHarness(id);
        if (owner.readable) {
          readiness.wakeReadable(id, owner.providerGeneration);
        }
        if (owner.nativeReady) readiness.wake(id, owner.providerGeneration);
        else if (owner.nativeUnavailable()) {
          coordinator.settleNativeUnavailable(id);
        }
      },
    });
    await coordinator.start();
    options.bindRequestEffects?.(
      coordinator,
      cfg.auth.username.toLowerCase() || "local",
    );
    options.phase?.("request-recovery-complete");
    check();
    bootstrap = new BootstrapRequests({
      cfg,
      auth,
      backend,
      store,
      availability: store.availability,
      window: () => coordinator.window(),
      diagnostic: (id, cause, method) =>
        operationDiagnostic(diagnostic, method ?? "bootstrap", id, cause),
    });
    await bootstrap.start();
    options.phase?.("auth-bootstrap-complete");
    check();
    maintenance = setInterval(function maintainService() {
      try {
        coordinator.maintenance();
      } catch (error) {
        diagnostic("warn", "request maintenance", error);
      }
      try {
        transport.maintenance();
      } catch (error) {
        diagnostic("warn", "connection maintenance", error);
      }
      try {
        options.savedBranches?.reclaimOneRetired();
      } catch (error) {
        diagnostic("warn", "saved-branch reclaim", error);
      }
    }, cfg.requests.livenessms);
    await listener.handle({
      cfg,
      auth,
      bootstrap,
      get backend() {
        return instances.default.harness;
      },
      connections: transport,
      staticRoot,
      pageSeed: options.pageSeed,
      ...identity,
      terminals: options.terminals,
      inlineImages: options.inlineImages,
      localFiles: options.localFiles,
      pluginAssets: options.pluginAssets,
      peerTransport: options.peerTransport,
      operationDiagnostic: (operation, id, cause) =>
        operationDiagnostic(diagnostic, operation, id, cause),
    });
    options.phase?.("routes-listening");
    check();
    // Recorded profiles are attach-only and have their own readiness. Neither
    // they nor the default adapter make the other wait for native bootstrap.
    if (options.bindInstanceLifecycle) {
      void Promise.allSettled(
        [...instances.values()].filter((owner) => owner !== instance).map(
          attach,
        ),
      ).then(() => {
        if (!stopping) options.phase?.("secondary-initial-attach-settled");
      }).catch((error) => diagnostic("warn", "Secondary attachment", error));
    }
    let defaultStarted = false;
    try {
      await startInstance(
        instance,
        index,
        ownership,
        transport,
        sources,
        instances.size === 1,
        options.requestHandles,
        readiness,
        options.heldTranscripts,
        options.phase,
        options.originsByMessageIDs,
      );
      defaultStarted = true;
    } catch (cause) {
      if (
        !shouldIsolateDefaultStartupFailure(
          instances.size,
          Boolean(stopping),
          Boolean(options.signal?.aborted),
        )
      ) {
        throw cause;
      }
      await retireFailedInstance(
        instance,
        cause,
        "instance.start",
        "Starting default execution instance",
      );
    }
    check();
    options.phase?.(
      defaultStarted ? "default-adapter-started" : "default-adapter-failed",
    );
    return {
      server,
      instances,
      get backend() {
        return instances.default.harness;
      },
      index,
      ownership,
      migrating: rpc.migrating,
      connections: transport,
      requests: coordinator,
      stop,
    };
  } catch (error) {
    try {
      try {
        if (instance.status === "failed") {
          requests?.settleNativeUnavailable(instance.descriptor.id);
        }
      } finally {
        await stop();
      }
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Service startup and cleanup failed",
        { cause: error },
      );
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancelled);
  }
}
