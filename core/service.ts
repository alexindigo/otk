// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import {
  type OtkDb,
  type Prefs,
  Requests,
  SessionOwners,
  type StorageAvailability,
  StorageFailure,
} from "@otk/store";
import {
  type DiagnosticSink,
  type Preferences,
  type SessionMetadata,
  StoppedError,
} from "@otk/protocol";
import { AuthState } from "./auth/state.ts";
import type { ServiceConfig } from "./config/schema.ts";
import { IndexStore } from "./index/store.ts";
import { claimProvenSession, OwnershipMap } from "./index/ownership.ts";
import type { DirectoryWrites } from "./index/session-reads.ts";
import { Connections } from "./ws/connections.ts";
import type { ConnectionRequests, FrameSource } from "./ws/connections.ts";
import type { RpcRegistry } from "./ws/registry.ts";
import { bind } from "./http/server.ts";
import { servedBuild } from "./http/served-build.ts";
import { diagnosticsLog } from "./diagnostics-log.ts";
import { operationDiagnostic, publicFailure } from "./requests/failures.ts";
import type { SectionObserver } from "./diagnostics.ts";
import { RequestCoordinator } from "./requests/coordinator.ts";
import { BootstrapRequests } from "./http/bootstrap.ts";
import { clientRequestPolicy } from "./config/schema.ts";
import { StorageFeature } from "./features/storage.ts";
import {
  type DurableStorageRequests,
  StorageRequests,
} from "./requests/storage.ts";
import type { TerminalSockets } from "./terminals/mux.ts";
import type { InlineImages } from "./files/inline-images.ts";
import type { InstanceRegistry, InstanceRuntime } from "./instances.ts";
import type { RequestHandles } from "./features/request-handles.ts";
import type { PageSeed } from "./http/static.ts";
import type { HeldTranscriptWindow } from "./features/held-transcripts.ts";
import type { HelperStartLabels } from "./features/helper-start-labels.ts";
import type { WebSocketPeerTransport } from "./peers/websocket.ts";
import type { StartupPhase } from "./startup-phases.ts";
import { heldOperation, rawHeldContent } from "./held-transcript-input.ts";
import { HeldPublicationWork } from "./storage/held-transcript-runtime.ts";

interface CoreFeatures {
  cfg: ServiceConfig;
  instances: InstanceRegistry;
  prefs: Prefs<Preferences>;
  rpc: RpcRegistry;
  staticRoot: string;
  pageSeed?: PageSeed;
  index?: IndexStore;
  sources?: readonly FrameSource[];
  requestHandles?: RequestHandles;
  heldTranscripts?: HeldTranscriptWindow;
  directoryWrites?: DirectoryWrites;
  helperStartLabels?: HelperStartLabels;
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
  peerTransport?: WebSocketPeerTransport;
  bindInstanceLifecycle?(lifecycle: {
    attach(instance: InstanceRuntime): Promise<void>;
    publish(instance: InstanceRuntime): void;
  }): void;
  stopInstanceAdmission?(): Promise<void>;
}
export type CoreOptions =
  & CoreFeatures
  & (
    | { store: OtkDb; ownership?: OwnershipMap; durable?: never }
    | {
      store?: never;
      ownership?: never;
      durable: {
        availability: StorageAvailability;
        ownership: OwnershipMap;
        receipts: DurableStorageRequests;
        /** Enable ordered synchronous callbacks for a custom, non-native registry. */
        standaloneCallbacks?: boolean;
        close(): Promise<void>;
      };
    }
  );
export interface CoreServer {
  server: Deno.HttpServer<Deno.NetAddr>;
  instances: InstanceRegistry;
  /** Compatibility projection of the single instance, not a second owner. */
  backend: Harness;
  index: IndexStore;
  ownership: OwnershipMap;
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
  requests?: Pick<RequestCoordinator, "wake">,
  held?: HeldTranscriptWindow,
  phase?: StartupPhase,
  publication?: {
    held?: HeldPublicationWork;
    standalone?: boolean;
    diagnostic?: DiagnosticSink;
    joinOnClose?(join: () => Promise<void>): void;
  },
): Promise<void> {
  const admission = ownership.scope(instance.publication());
  const view = index.scoped(admission);
  const { active, allows, claim, instanceID } = admission;
  const heldWork = publication?.held ??
    (held?.writes || view.admitLive ? new HeldPublicationWork() : undefined);
  function trackHeld(work: void | Promise<void>) {
    heldWork?.track(work);
    return work;
  }
  const removals = new HeldPublicationWork();
  function deletePublishedSession(id: string, current = () => true) {
    const result = index.deleteSession(admission, id, current, "remove");
    if (typeof result === "boolean") return;
    const work = result.then(() => {});
    removals.track(work);
    return work;
  }
  const allowRelated = (event: import("@otk/protocol").ContentOp) => {
    const related = event.op === "task.progress"
      ? event.childSessionID
      : event.op === "permission.upsert" || event.op === "question.upsert"
      ? event.request.sessionID
      : event.op === "form.upsert" && event.request.owner.kind === "session"
      ? event.request.owner.sessionID
      : event.op === "permission.remove" || event.op === "question.remove"
      ? event.sessionID
      : undefined;
    return !related || allows(related);
  };
  if (held) {
    instance.transcript?.bindRetention((id, input, existing) => {
      if (!active()) return;
      try {
        if (!allowRelated(heldOperation(input))) return;
        if (existing ? admission.owns(id) : claim(id)) {
          trackHeld(
            held.content({ instanceID, sessionID: id }, input, existing),
          );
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
  async function restoreUnseen(current: () => boolean): Promise<void> {
    const digest = instance.digest?.bridge;
    if (unseenRestored || !digest) return;
    const owners = sources.filter((source) => source.restoreUnseenProjects);
    if (!owners.length) return;
    const ids = retained(
      owners.flatMap((source) => source.retainedTerminals?.() ?? []),
    ).filter((id) => !index.getMetadata(id));
    if (!ids.length) return;
    const signal = instance.publicationSignal;
    const rows = await digest.read("identity.batch", {
      ids,
      persistedFirst: true,
    }, {
      owner: `unseen-projects:${instanceID}`,
      priority: "user",
      signal,
    });
    for (const source of owners) {
      if (!current() || signal.aborted) return;
      await source.restoreUnseenProjects!(instanceID, rows, current);
    }
    unseenRestored = current();
  }
  let authoritySupplied = false;
  const wakeWhenReady = () => {
    if (instance.nativeReady) {
      requests?.wake(instanceID, instance.providerGeneration);
    }
  };
  const emitContent: HarnessSink["content"] = (id, event, clock) => {
    for (const source of sources) source.content?.(id, event);
    connections.content(
      id,
      requestHandles?.content(admission, event) ?? event,
      clock,
    );
  };
  function retainStandalone(
    id: string,
    event: Parameters<HarnessSink["content"]>[1],
  ) {
    if (!held || instance.transcript || event.op === "part.blocks") return;
    const input = rawHeldContent(event);
    if (input) trackHeld(held.content({ instanceID, sessionID: id }, input));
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
    connection: (state) => {
      if (!active()) return;
      if (state !== "connected") unseenRestored = false;
      instance.connectionState = state;
      connections.instanceConnection?.(instanceID, state);
      if (state !== "connected") index.projectAuthority("stale", instanceID);
      if (index.defaultInstance === instanceID) connections.connection(state);
      if (state === "connected" && index.defaultInstance === instanceID) {
        phase?.("native-ready");
      }
      wakeWhenReady();
    },
    projectAuthority: (value) => {
      if (!active()) return;
      authoritySupplied = true;
      index.projectAuthority(value, instanceID);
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
    indexReset: (rows) => trackHeld(view.resetMetadata(rows)),
    indexUpsert: (row, current) => trackHeld(view.upsertMetadata(row, current)),
    indexRemove: deletePublishedSession,
    content: (id, event, clock) => {
      if (!active()) return;
      if (allowRelated(event) && claim(id)) {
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
        if (input) {
          trackHeld(held.content({ instanceID, sessionID: id }, input, true));
        }
      }
    },
    heldRepair: (id, target) => {
      if (active() && admission.owns(id)) {
        trackHeld(held?.invalidate({ instanceID, sessionID: id }, target));
      }
    },
    ...((heldWork || instance.digest) && {
      async joinPublication(current: () => boolean, ready = false) {
        if (!active() || !current()) return;
        if (ready) instance.transcript?.flushRetention();
        await removals.join();
        await heldWork?.join();
        if (ready) await restoreUnseen(() => active() && current());
      },
    }),
    historyStarted: () => {
      if (active()) instance.historyStarted();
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
    },
    invalidate: (value) => {
      if (active()) connections.transcriptInvalidated(admission, value);
    },
  };
  const orderedCallbacks = publication?.standalone ??
    (!!ownership.writes && !instance.harness.acknowledgedPublication);

  // Legacy standalone producers have no awaitable parser dispatch. Keep the
  // order in which they called their sink, using the same scoped writer as
  // native adapters. No callback after a failed write certifies readiness.
  let tail = Promise.resolve();
  let generation = 0;
  let failedGeneration: number | undefined;
  let starting = true;
  let startupFailed: { error: unknown } | undefined;
  if (orderedCallbacks) publication?.joinOnClose?.(() => tail);
  function enqueue(apply: (current: () => boolean) => void | Promise<void>) {
    if (!active()) return;
    const submitted = generation;
    const current = () => active() && submitted === generation;
    const work = tail.then(async () => {
      if (!current() || failedGeneration === submitted) return;
      await apply(current);
    });
    tail = work.catch((error) => {
      if (!current()) return;
      failedGeneration = submitted;
      if (starting) startupFailed = { error };
      else publication?.diagnostic?.("warn", "standalone publication", error);
    });
    return work;
  }
  function prove(id: string, current: () => boolean, row?: SessionMetadata) {
    return view.admitLive?.({
      id,
      parentID: row?.parentID,
      terminal: row?.activity?.terminal,
    }, current) ?? claimProvenSession(admission, id, row?.parentID);
  }
  async function startupJoin() {
    let last: Promise<void>;
    do {
      last = tail;
      await last;
    } while (tail !== last);
    starting = false;
    if (startupFailed) throw startupFailed.error;
    wakeWhenReady();
  }
  const standalone: Partial<typeof sink> = {
    async joinPublication(current, ready) {
      await tail;
      if (current()) await sink.joinPublication?.(current, ready);
    },
    connection(state) {
      if (state !== "connected") {
        generation++;
        sink.connection(state);
      } else {enqueue(async (current) => {
          await sink.joinPublication?.(current, true);
          if (current()) sink.connection(state);
        });}
    },
    indexUpsert(row, stillCurrent = () => true) {
      row = structuredClone(row);
      return enqueue(async (generation) => {
        const current = () => generation() && stillCurrent();
        if (await prove(row.id, current, row) && current()) {
          await view.upsertMetadata(row, current);
          await sink.joinPublication?.(current);
        }
      });
    },
    indexReset(rows) {
      rows = structuredClone(rows);
      enqueue(async (current) => {
        const accepted: SessionMetadata[] = [];
        for (const row of rows) {
          if (!current()) return;
          if (await prove(row.id, current, row)) accepted.push(row);
        }
        if (!current()) return;
        await view.resetMetadata(accepted, current);
        await sink.joinPublication?.(current);
      });
    },
    indexRemove(id, stillCurrent = () => true) {
      return enqueue(async (generation) => {
        const current = () => generation() && stillCurrent();
        if (current() && await prove(id, current) && current()) {
          await sink.indexRemove(id, current);
        }
      });
    },
    content(id, op, clock) {
      op = structuredClone(op);
      clock = clock && structuredClone(clock);
      enqueue(async (current) => {
        if (!allowRelated(op) || !await prove(id, current) || !current()) {
          return;
        }
        retainStandalone(id, op);
        await sink.joinPublication?.(current);
        if (current()) emitContent(id, op, clock);
      });
    },
    heldContent(id, op) {
      op = structuredClone(op);
      enqueue(async (current) => {
        sink.heldContent?.(id, op);
        await sink.joinPublication?.(current);
      });
    },
    heldRepair(id, repair) {
      repair = structuredClone(repair);
      enqueue(async (current) => {
        sink.heldRepair?.(id, repair);
        await sink.joinPublication?.(current);
      });
    },
    historyStarted() {
      enqueue(() => sink.historyStarted?.());
    },
    bootstrapComplete() {
      enqueue(() => sink.bootstrapComplete());
    },
    invalidate(value) {
      value = structuredClone(value);
      enqueue(() => sink.invalidate(value));
    },
  };
  return instance.start({
    index: view,
    get retainedSessions() {
      return retained(sources.flatMap((source) => source.retained?.() ?? []));
    },
    ...sink,
    ...(orderedCallbacks ? standalone : {}),
  }).then(orderedCallbacks ? startupJoin : wakeWhenReady);
}
/** Takes ownership of the instance resources, sources and store on entry, even if startup fails. */
export async function startCore(options: CoreOptions): Promise<CoreServer> {
  const { cfg, instances, store, prefs, rpc, staticRoot } = options;
  const storage = options.durable ?? store!;
  const instance = instances.default;
  const sources = [...options.sources ?? []];
  let requests: RequestCoordinator | undefined;
  let bootstrap: BootstrapRequests | undefined;
  let maintenance: ReturnType<typeof setInterval> | undefined;
  let maintenanceWork: Promise<void> | undefined;
  let connections: Connections | undefined,
    server: Deno.HttpServer<Deno.NetAddr> | undefined;
  let stopping: Promise<void> | undefined;
  const starts = new Map<InstanceRuntime, Promise<void>>();
  const standaloneJoins: (() => Promise<void>)[] = [];
  const heldPublications = new Map<string, HeldPublicationWork>();
  const lifetimePublications = new Set<Promise<unknown>>();
  function heldPublication(id: string): HeldPublicationWork | undefined {
    if (!options.heldTranscripts?.writes) return;
    let work = heldPublications.get(id);
    if (!work) heldPublications.set(id, work = new HeldPublicationWork());
    return work;
  }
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
      if (connections) await attempt(() => connections!.close());
      else {
        for (const source of sources) {
          await attempt(() => source.close?.());
        }
      }
      // Cancel and join in-flight profile materialization before taking the
      // final registry snapshot. Registered native lifetimes detach below.
      await attempt(() => options.stopInstanceAdmission?.());
      await attempt(() => maintenanceWork);
      await attempt(() => requests?.stop());
      if (bootstrap) await attempt(() => bootstrap!.stop());
      for (const owner of instances.values()) await attempt(() => owner.stop());
      // Retire the adapters first so a bootstrap waiting on native I/O can return.
      await Promise.allSettled(starts.values());
      await Promise.all(standaloneJoins.map((join) => join()));
      await Promise.allSettled(lifetimePublications);
      for (const work of heldPublications.values()) {
        await attempt(() => work.join());
      }
      if (server) await attempt(() => server!.shutdown());
      await attempt(() => storage.close());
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
    const publicationOptions = (owner: InstanceRuntime) => ({
      held: heldPublication(owner.descriptor.id),
      standalone: !!options.durable && (options.durable.standaloneCallbacks ??
        !owner.harness.acknowledgedPublication),
      diagnostic,
      joinOnClose(join: () => Promise<void>) {
        standaloneJoins.push(join);
      },
    });
    const index = options.index ?? new IndexStore();
    const ownership = options.durable?.ownership ?? options.ownership ??
      new OwnershipMap(new SessionOwners(store!), diagnostic);
    index.bindProjectOwners(ownership, instance.descriptor.id);
    const held = options.heldTranscripts;
    if (held?.writes) {
      const unbind = index.bindLifetimeAdmission({
        current: () => !stopping,
        admit({ id, before, kind, owner }) {
          const instanceID = ownership.get(id);
          if (instanceID === undefined) return owner === undefined;
          if (owner !== undefined && owner !== instanceID) return false;
          const runtime = instances.get(instanceID);
          const publication = runtime?.publication();
          if (publication && !publication.active()) return false;
          if (kind === "metadata" && before?.deleted) return true;
          const key = { instanceID, sessionID: id };
          const verdict = held.directory.verdict(key);
          const deleting = kind === "deleted" || kind === "recover-delete";
          const wanted = deleting ? "deleted" : "live";
          if (verdict.state === wanted) return true;
          if (kind === "recover-delete" && !before?.deleted) return false;
          // Live native tails are not durable claims. Number and retain them
          // before submitting the purge, not from the published tombstone.
          if (deleting) runtime?.observeSessionTerminal(id, "deleted");
          return Promise.resolve(held.lifetime(key, deleting)).then(() => {
            const acknowledged = held.directory.verdict(key);
            return () => {
              if (
                publication && !publication.active() ||
                ownership.get(id) !== instanceID
              ) return false;
              const live = held.directory.verdict(key);
              return acknowledged.state === wanted && live.state === wanted &&
                live.generation === acknowledged.generation;
            };
          });
        },
        track(work) {
          lifetimePublications.add(work);
          const settled = () => lifetimePublications.delete(work);
          void work.then(settled, settled);
        },
      });
      sources.push({ listen: () => () => {}, close: unbind });
    }
    // Direct composition retains its synchronous observer semantics. For the
    // worker, the observer is only a live idle signal, never a lifetime writer.
    const stopTranscriptObservation = index.observe(
      function observeTranscriptTerminal(entry, previous) {
        const held = options.heldTranscripts;
        const deleted = !!entry.deleted;
        const deletionChanged = deleted !== !!previous?.deleted;
        const idle = !deleted && previous && !previous.deleted &&
          entry.status === "idle" && entry.activityAuthority === "current" &&
          (previous.status !== "idle" ||
            previous.activityAuthority !== "current");
        const terminal = !held?.writes && deleted && deletionChanged
          ? "deleted"
          : idle
          ? "idle"
          : undefined;
        // An accepted live row is also native evidence that the session
        // exists: it reopens a session native had called missing.
        const missing = !!held && !deleted && !deletionChanged &&
          !held.writes && held.directory.isMissing(entry.id);
        if (
          !terminal && (!held || held.writes || !deletionChanged) && !missing
        ) {
          return;
        }
        const instanceID = ownership.get(entry.id);
        if (instanceID === undefined) return;
        const key = { instanceID, sessionID: entry.id };
        // Number the last trusted text before deleting the held copy or
        // allowing the index to enqueue the accepted terminal change.
        if (
          terminal && (entry.owner === undefined || entry.owner === instanceID)
        ) {
          instances.get(instanceID)?.observeSessionTerminal(entry.id, terminal);
        }
        if (held && !held.writes && (deletionChanged || missing)) {
          held.lifetime(key, deleted);
        }
      },
    );
    sources.push({ listen: () => () => {}, close: stopTranscriptObservation });
    rpc.bindSessions(instances, ownership);
    if (options.heldTranscripts) {
      rpc.bindDirectory(
        options.heldTranscripts.directory,
        held?.writes && options.directoryWrites
          ? {
            ...options.directoryWrites,
            confirmDelete: (scope, id, current, recovery) =>
              index.deleteSession(
                scope,
                id,
                current,
                recovery ? "recover" : "confirm",
              ),
          }
          : options.directoryWrites,
      );
    }
    const coordinator = requests = new RequestCoordinator({
      registry: rpc,
      receipts: options.durable?.receipts ??
        new StorageRequests(new Requests(store!)),
      policy: cfg.requests,
      log: diagnostic,
      diagnostic: (id, cause, method) =>
        operationDiagnostic(diagnostic, method ?? "request", id, cause),
    });
    rpc.context.scheduleBackground = coordinator.scheduleBackground.bind(
      coordinator,
    );
    sources.push(
      new StorageFeature(
        storage.availability,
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
    check();
    const listener = bind(cfg, undefined, diagnostic, options.requested);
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
        server: identity,
        identity: () => cfg.auth.username.toLowerCase() || "local",
        policy: clientRequestPolicy(cfg),
        helloms: cfg.connection.helloms,
        attachments: cfg.attachments,
        hydrationSettings: {
          recentSessionsPerProject: cfg.hydration.recentSessionsPerProject,
          tasksPageSize: cfg.hydration.tasksPageSize,
        },
        requested: options.requested,
        phase: options.phase,
        projectOrder: options.projectOrder,
        programs: options.programs,
      },
      sources,
      options.diagnostics,
      options.helperStartLabels,
    );
    const readiness: Pick<RequestCoordinator, "wake"> = {
      wake(harnessID, generation) {
        coordinator.wake(harnessID, generation);
        options.wakeRequestEffects?.(harnessID, generation);
      },
    };
    const attach = (owner: InstanceRuntime): Promise<void> => {
      const existing = starts.get(owner);
      if (existing) return existing;
      if (stopping) {
        return Promise.reject(new StoppedError("Instance admission stopped"));
      }
      const id = owner.descriptor.id;
      const starting = Promise.resolve().then(async () => {
        if (stopping) throw new StoppedError("Instance admission stopped");
        await options.prepareInstance?.(owner);
        if (stopping) throw new StoppedError("Instance admission stopped");
        transport.instanceConnection(id, "connecting");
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
          publicationOptions(owner),
        );
      }).catch(async (cause) => {
        if (stopping) return;
        const failure = publicFailure(
          cause,
          (key, error) =>
            operationDiagnostic(diagnostic, "instance.attach", key, error),
          { actionLabel: "Attaching execution instance" },
        );
        owner.container = { status: "error", failure };
        coordinator.settleNativeUnavailable(id);
        transport.instanceConnection(id, "reconnecting");
        await owner.stop().catch((error) =>
          operationDiagnostic(
            diagnostic,
            "instance.detach",
            crypto.randomUUID(),
            error,
          )
        );
      });
      starts.set(owner, starting);
      return starting;
    };
    options.bindInstanceLifecycle?.({
      attach,
      publish: (owner) => {
        const id = owner.descriptor.id;
        transport.publishHarness(id);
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
      availability: storage.availability,
      window: () => coordinator.window(),
      diagnostic: (id, cause, method) =>
        operationDiagnostic(diagnostic, method ?? "bootstrap", id, cause),
    });
    await bootstrap.start();
    options.phase?.("auth-bootstrap-complete");
    check();
    const sweepReceipts = async function sweepReceipts(): Promise<void> {
      try {
        await coordinator.maintenance();
      } catch (error) {
        diagnostic("warn", "request maintenance", error);
      }
    };
    maintenance = setInterval(function maintainReceipts() {
      if (maintenanceWork) return;
      maintenanceWork = sweepReceipts().finally(() => {
        maintenanceWork = undefined;
      });
    }, cfg.requests.livenessms);
    await listener.handle({
      cfg,
      auth,
      bootstrap,
      backend,
      connections: transport,
      staticRoot,
      pageSeed: options.pageSeed,
      ...identity,
      terminals: options.terminals,
      inlineImages: options.inlineImages,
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
      publicationOptions(instance),
    );
    check();
    options.phase?.("default-adapter-started");
    return {
      server,
      instances,
      backend,
      index,
      ownership,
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
