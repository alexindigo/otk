// SPDX-License-Identifier: LGPL-3.0-only
import { gzipSync } from "node:zlib";
import { parseJson } from "@otk/json";
import {
  capabilityNames,
  checkClientFrameSize,
  ContentDeliveryDiagnostics,
  INBOX_PACKET_BYTES,
  instanceLabel,
  isAttentionOp,
  isInboxBulk,
  isSessionID,
  MAX_UPLOAD_BYTES,
  PROTOCOL_VERSION,
  requestFingerprint,
  requestRef,
  SIDECAR_VERSION,
  transcriptPaintWitness,
  transcriptPosition,
} from "@otk/protocol";
import type {
  ClientFrame,
  ClientRequestPolicy,
  ContentClock,
  ContentHeadFrame,
  ContentOp,
  HarnessInstance,
  HarnessRoster,
  HarnessState,
  HydrationSettings,
  IndexEntry,
  MessagePolicy,
  Preferences,
  ProgramsFrame,
  ProjectOrderFrame,
  RequestControl,
  RequestRef,
  ServerFrame,
  TranscriptInvalidation,
  TranscriptVersion,
  ViewLease,
} from "@otk/protocol";
import { type Harness, type HarnessCore, HarnessError } from "@otk/harness";
import type { Prefs } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import { IndexView } from "../index/view.ts";
import { object, sessionID, viewLease } from "./params.ts";
import type { RpcRegistry } from "./registry.ts";
import type { SectionObserver } from "../diagnostics.ts";
import type {
  RequestCoordinator,
  RequestRecipient,
} from "../requests/coordinator.ts";
import { startupFramePhase, type StartupPhase } from "../startup-phases.ts";
import { ExecutionFailure, publicFailure } from "../requests/failures.ts";
import type { InstanceRuntime } from "../instances.ts";
import type { SessionAdmission } from "../index/ownership.ts";
import { layoutCommits } from "../features/layout-commits.ts";
import type { HelperStartLabels } from "../features/helper-start-labels.ts";
import {
  type CollapsedPartCache,
  type DeliverBodiesOptions,
  withEventOrigins,
} from "../features/message-bodies.ts";
import { ConnectionOutbox } from "./outbox.ts";
import { InboxDelivery, type InboxWire } from "./inbox-delivery.ts";
import {
  armedDeliveryLimits,
  canCompactUnclockedOrdered,
  classifyContentDelivery,
  classifyResumeDelivery,
  collapseBridgedContentEvents,
  collapseLiveContentEvent,
  contentEventMessageID,
  formatContentDeliveryReason,
  invalidateStaleCollapsedParts,
  isPromptAdmissionMethod,
  isPromptContinuationMethod,
  PromptResponseRegistry,
  resolveDeliveryTier,
  selectGapBridgeEvents,
  SessionContentJournal,
  shouldHoldArmedSubscription,
} from "./content-delivery.ts";

const wireTextEncoder = new TextEncoder();
export const WS_GZIP_MIN_BYTES = 1024;

/** Compress large outbound WS JSON packets as binary gzip frames when negotiated. */
export function encodeWirePacket(
  packet: string,
  compressGzip: boolean,
): string | Uint8Array<ArrayBuffer> {
  if (!compressGzip || packet.length < WS_GZIP_MIN_BYTES) return packet;
  const raw = wireTextEncoder.encode(packet);
  if (raw.byteLength < WS_GZIP_MIN_BYTES) return packet;
  const compressed = gzipSync(raw);
  if (compressed.byteLength >= raw.byteLength) return packet;
  const { buffer, byteOffset, byteLength } = compressed;
  if (!(buffer instanceof ArrayBuffer)) return new Uint8Array(compressed);
  return new Uint8Array(buffer, byteOffset, byteLength);
}

interface ConnectionSessionCursor {
  lastFullClock?: ContentClock;
  version?: TranscriptVersion;
  omitted: boolean;
}

interface Connection {
  open(): boolean;
  disconnect(code: number, reason: string): void;
  outbox: ConnectionOutbox;
  inbox: InboxDelivery;
  welcomed: boolean;
  principal: string;
  transcriptResume?: true;
  contentHead?: true;
  clientPing?: true;
  compressGzip?: true;
  orderRevision?: number;
  programsRevision?: number;
  sessions: Set<string>;
  sessionCursors: Map<string, ConnectionSessionCursor>;
  view: ViewLease;
  index: IndexView;
  sources: readonly FrameSource[];
  close(): void;
}
export interface FrameSource {
  /** Aggregate admitted transcript demand, independent of any one browser. */
  subscriptions?(sessionID: string, count: number): void;
  /** Native lifecycle, independent of browser connections and index publication. */
  connection?(state: HarnessState): void;
  /** Native lifecycle of one instance, for owner-scoped source leases. */
  instanceConnection?(instance: string, state: HarnessState): void;
  /** Native async history bootstrap started for this instance. */
  historyStarted?(instance: string): void;
  /** Native initial inventory / bootstrap finished for this instance. */
  bootstrapComplete?(instance: string): void;
  /** Durable unseen-finish restoration finished for this instance. */
  unseenRestored?(instance: string): void;
  /** Keyed native startup demand. A durable finish alone is not demand. */
  retained?(): readonly string[];
  /** Native content of a session this instance streams, as facts. */
  content?(sessionID: string, event: ContentOp): void;
  /** Select durable unseen finishes from already-bounded history candidates. */
  retainedTerminals?(candidates?: readonly string[]): readonly string[];
  restoreUnseenProjects?(
    instance: string,
    rows: readonly import("@otk/harness").SessionIdentity[],
    current: () => boolean,
  ): Promise<void>;
  /** Refresh connection-owned demand before admitting work for a changed view. */
  viewChanged?(): void;
  /** Lease membership changed: `rows` names the admitted or retired
   * identities; without it the whole lease was replaced. */
  entriesChanged?(rows?: readonly string[]): void;
  /** Feature-owned connection projection, with its own local revisions. */
  open?(
    view: () => ViewLease,
    id: string,
    entries: () => ReadonlySet<string>,
  ): FrameSource;
  keys?(view: ViewLease): readonly string[];
  project?(entry: IndexEntry, view: ViewLease): IndexEntry;
  snapshot?(signal?: AbortSignal): ServerFrame | Promise<ServerFrame>;
  inboxSnapshot?(
    signal: AbortSignal,
    publish: (wire: InboxWire) => void,
  ): Promise<void>;
  listen(listener: (frame: ServerFrame) => void): () => void;
  close?: (() => void) | (() => Promise<void>);
}
export interface ConnectionRequests {
  coordinator: RequestCoordinator;
  diagnostic?: (operation: string, id: string, cause: unknown) => void;
  identity(): string;
  policy: ClientRequestPolicy;
  helloms: number;
  requested?: () => void;
  phase?: StartupPhase;
  attachments?: import("@otk/protocol").AttachmentPolicy;
  hydrationSettings?: HydrationSettings;
  projectOrder?: {
    readonly revision: number;
    frame(user: string): ProjectOrderFrame;
    listen(listener: (user: string) => void): () => void;
  };
  programs?: {
    frame(user: string): ProgramsFrame;
    listen(listener: (user: string) => void): () => void;
  };
}
/** Decide whether an incoming view lease requires a fresh inbox.snapshot
 * baseline: true before the first baseline, while InboxDelivery awaits a
 * rebaseline, or whenever directory changes. */
export function shouldRunInboxSnapshot(
  hasInboxSnapshot: boolean,
  snapshotDirectory: string | undefined,
  nextDirectory: string | undefined,
  needsRebaseline = false,
): boolean {
  return !hasInboxSnapshot || needsRebaseline ||
    nextDirectory !== snapshotDirectory;
}

export type SnapshotMode = "full" | "onlyInbox" | "skipInbox";

/** Coalesce a pending snapshot mode with an incoming request without losing
 * either an inbox rebaseline or non-inbox view snapshots / view.ready. */
export function mergeSnapshotMode(
  current: SnapshotMode | undefined,
  incoming: SnapshotMode,
): SnapshotMode {
  if (!current || current === incoming) return incoming;
  return "full";
}

export interface SnapshotPassResult {
  readonly superseded: boolean;
}

export interface ConnectionSnapshots {
  run(mode: SnapshotMode): Promise<void>;
}

/** Serialize all snapshot and InboxDelivery rebaseline runs on one connection
 * so at most one pass is active at a time, coalescing overlapping requests.
 * Auto-retries `"onlyInbox"` ONLY when a pass was superseded by a newer view
 * epoch or ran as `"skipInbox"` while `needsRebaseline` remained true,
 * guaranteeing forward progress with zero possibility of spinning. */
export function createConnectionSnapshots(o: {
  aborted(): boolean;
  needsRebaseline(): boolean;
  execute(mode: SnapshotMode): Promise<SnapshotPassResult>;
}): ConnectionSnapshots {
  let active: Promise<void> | undefined;
  let pending: SnapshotMode | undefined;
  const drain = async () => {
    while (!o.aborted()) {
      const mode = pending;
      if (!mode) return;
      pending = undefined;
      const { superseded } = await o.execute(mode);
      if (o.aborted()) return;
      if (
        !pending && o.needsRebaseline() &&
        (superseded || mode === "skipInbox")
      ) {
        pending = "onlyInbox";
      }
    }
  };
  return {
    run(mode) {
      if (o.aborted()) return Promise.resolve();
      pending = mergeSnapshotMode(pending, mode);
      if (!active) {
        active = drain().finally(() => {
          active = undefined;
        });
      }
      return active;
    },
  };
}

/** Socket recipients own delivery and leases, never action execution. */
export class Connections {
  readonly contentDelivery = new ContentDeliveryDiagnostics("fanout");
  readonly promptResponses: PromptResponseRegistry;
  #connections = new Set<Connection>();
  #counts = new Map<string, number>();
  #armedLeases = new Set<string>();
  #journal: SessionContentJournal;
  #bound = new Map<
    string,
    Pick<HarnessCore, "subscriptions" | "resumeTranscript"> & {
      readonly instanceID?: string;
    }
  >();
  #paintWitnesses = new Set<string>();
  /** Last-subscriber transport handover; explicit unsubscribe is immediate. */
  #handovers = new Map<string, ReturnType<typeof setTimeout>>();
  harnessState: HarnessState = "connecting";
  #stops: (() => void)[] = [];
  #pendingLeaseCloses = new Set<Promise<void>>();
  #leaseCloseErrors: unknown[] = [];
  #closed = false;
  constructor(
    private readonly initialBackend: Harness,
    readonly index: IndexStore,
    readonly url: string,
    readonly prefs: Prefs<Preferences>,
    readonly rpc: RpcRegistry,
    readonly messages: MessagePolicy,
    readonly requests: ConnectionRequests & {
      server: Readonly<{
        build: string;
        instance: string;
        name?: string;
        nameConfigured?: true;
      }>;
    },
    readonly sources: readonly FrameSource[] = [],
    readonly diagnostics?: SectionObserver,
    readonly helperStartLabels?: HelperStartLabels,
    readonly originsByMessageIDs?: DeliverBodiesOptions["originsByMessageIDs"],
    readonly collapsedParts?: CollapsedPartCache,
    readonly hasPendingPrompt?: (sessionID: string) => boolean,
  ) {
    const deliveryLimits = armedDeliveryLimits(messages);
    this.#journal = new SessionContentJournal({
      maxOps: deliveryLimits.journalMaxOps,
      maxBytes: deliveryLimits.journalMaxBytes,
    });
    this.promptResponses = new PromptResponseRegistry({
      hasPendingPrompt,
      isSessionBusy: (id) => {
        const status = this.index.getMetadata(id)?.status;
        return status === "busy" || status === "retry";
      },
      onRetire: (id, settled) => this.#releaseArmedLease(id, settled),
    });
    try {
      const ownership = rpc.context.sessionReads.ownership;
      if (ownership) {
        this.#stops.push(ownership.observeAdmission((id) => {
          if (this.#effectiveCount(id) > 0) this.#bindAdmittedSubscription(id);
        }));
      }
      this.#stops.push(index.observe((entry, previous) => {
        if (!previous && this.#effectiveCount(entry.id) > 0) {
          this.#bindAdmittedSubscription(entry.id);
        }
        if (entry.deleted) {
          this.#journal.clear(entry.id);
          this.collapsedParts?.deleteSession(entry.id);
          for (const c of this.#connections) c.sessionCursors.delete(entry.id);
        }
        this.promptResponses.observeIndex(entry, previous);
      }));
      if (this.requests.coordinator.listenRequestAdmitted) {
        this.#stops.push(
          this.requests.coordinator.listenRequestAdmitted((info) => {
            if (!isPromptContinuationMethod(info.method)) return;
            const targetSessionID = info.sessionID ??
              this.rpc.resolveSessionID({ resource: info.resource });
            if (!targetSessionID) return;
            this.notePromptActivity(info.method, targetSessionID, {
              promptMessageID: isPromptAdmissionMethod(info.method)
                ? info.resource
                : undefined,
              intentKey: info.intentKey,
            });
          }),
        );
      }
      if (this.rpc.observeSessionActivity) {
        this.#stops.push(this.rpc.observeSessionActivity((info) => {
          if (!isPromptContinuationMethod(info.method)) return;
          this.notePromptActivity(info.method, info.sessionID, {
            promptMessageID: isPromptAdmissionMethod(info.method)
              ? info.resourceID
              : undefined,
          });
        }));
      }
      this.#stops.push(index.listen((frame) => {
        this.requests.coordinator.transcriptFactsChanged();
        for (const c of this.#connections) {
          if (c.welcomed) c.index.refresh(frame);
        }
      }));
      this.#stops.push(
        prefs.listen((prefs) => this.broadcast(this.#prefsFrame(prefs))),
      );
      // Coalesce committed changes to order and membership, but always flush
      // both together before sending a frame that might contain project rows.
      const pending = new Set<string>();
      const flush = (user: string) => {
        if (pending.has(user)) return;
        pending.add(user);
        queueMicrotask(() => {
          pending.delete(user);
          if (this.#closed) return;
          for (const c of this.#connections) {
            if (c.principal === user) this.#flushProjectFrames(c);
          }
        });
      };
      for (
        const owner of [this.requests.projectOrder, this.requests.programs]
      ) {
        if (owner) this.#stops.push(owner.listen(flush));
      }
      for (const source of sources) {
        source.connection?.(this.harnessState);
        if (source.open) continue;
        this.#stops.push(source.listen((frame) => {
          if (frame.t === "forms.pending" || frame.t === "approvals") {
            this.requests.coordinator.transcriptFactsChanged();
          }
          this.broadcast(frame);
        }));
      }
      this.#stops.push(rpc.observeTranscriptMarks(() => {
        this.requests.coordinator.transcriptFactsChanged();
      }));
    } catch (error) {
      const failures: unknown[] = [error];
      for (const stop of this.#stops.splice(0).reverse()) {
        try {
          stop();
        } catch (failure) {
          failures.push(failure);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Connection subscriptions failed", {
          cause: error,
        });
      }
      throw error;
    }
  }
  get backend(): Harness {
    return this.rpc.context.sessionReads.instances?.default.harness ??
      this.initialBackend;
  }
  #flushProjectFrames(connection: Connection): void {
    if (!connection.welcomed || !connection.open()) {
      return;
    }
    const prepare = <T extends ProjectOrderFrame | ProgramsFrame>(
      operation: T["t"],
      read: () => T | undefined,
    ): T | undefined => {
      try {
        return read();
      } catch (cause) {
        publicFailure(
          cause,
          (id, error) => this.requests.diagnostic?.(operation, id, error),
        );
        // A failed read leaves the last sent revision intact for the next flush.
      }
    };
    const order = prepare("projects.order", () => {
      const owner = this.requests.projectOrder;
      if (owner && connection.orderRevision !== owner.revision) {
        return owner.frame(connection.principal);
      }
    });
    if (order) this.#send(connection, order);
    const programs = prepare(
      "programs",
      () => this.requests.programs?.frame(connection.principal),
    );
    if (programs && programs.revision !== connection.programsRevision) {
      this.#send(connection, programs);
    }
  }
  #beforeFrame(connection: Connection, frame: ServerFrame): void {
    if (
      frame.t !== "welcome" && frame.t !== "ping" && frame.t !== "pong" &&
      frame.t !== "error" &&
      frame.t !== "projects.order" && frame.t !== "programs"
    ) {
      this.#flushProjectFrames(connection);
    }
  }
  #send(connection: Connection, frame: ServerFrame): void {
    if (
      this.#connections.has(connection) &&
      connection.open()
    ) {
      this.#beforeFrame(connection, frame);
      const start = performance.now(), serialized = JSON.stringify(frame);
      this.diagnostics?.(`serialize:${frame.t}`, performance.now() - start);
      if (isInboxBulk(frame)) {
        connection.inbox.offer([serialized], frame.t === "inbox.snapshot");
        return;
      }
      connection.outbox.immediate(serialized);
      if (this.requests.phase) {
        const phase = startupFramePhase(frame);
        if (phase) this.requests.phase(phase);
      }
      if (frame.t === "projects.order") {
        connection.orderRevision = frame.revision;
      } else if (frame.t === "programs") {
        connection.programsRevision = frame.revision;
      }
    }
  }
  #sendCoalesced(
    connection: Connection,
    key: string,
    frame: ServerFrame,
  ): void {
    if (
      this.#connections.has(connection) &&
      connection.open()
    ) {
      this.#beforeFrame(connection, frame);
      const start = performance.now(), serialized = JSON.stringify(frame);
      this.diagnostics?.(`serialize:${frame.t}`, performance.now() - start);
      connection.outbox.coalesced(key, serialized);
    }
  }
  #prefsFrame(prefs = this.prefs.get()): ServerFrame {
    return { t: "prefs", prefs, layoutCommits: layoutCommits(this.prefs) };
  }
  broadcast(frame: ServerFrame): void {
    this.#fanout(frame, (c) => c.welcomed);
  }
  transcriptInvalidated(
    admission: SessionAdmission,
    value: TranscriptInvalidation,
  ): void {
    const demanded = value.sessionID === undefined
      ? new Set([...this.#counts.keys(), ...this.#armedLeases])
      : [value.sessionID];
    for (const sessionID of demanded) {
      if (!admission.owns(sessionID)) continue;
      this.#journal.clear(sessionID);
      this.collapsedParts?.deleteSession(sessionID);
      for (const c of this.#connections) c.sessionCursors.delete(sessionID);
      this.#fanout({
        t: "transcript.invalidated",
        instanceID: admission.instanceID,
        sessionID,
        version: value.version,
      }, (c) => c.welcomed && c.sessions.has(sessionID));
    }
  }
  /** Move live transcript subscriptions, handovers and browser baselines from
   * `fromInstance` to `toInstance` after an atomic ownership transfer commits. */
  transferSessionOwner(
    ids: readonly string[],
    fromInstance: string,
    toInstance: string,
  ): void {
    if (
      this.#closed || !fromInstance || !toInstance ||
      fromInstance === toInstance
    ) return;
    const unique = [...new Set(ids)].filter(Boolean);
    if (!unique.length) return;
    const registry = this.rpc.context.sessionReads.instances;
    const fromRuntime = registry?.get(fromInstance);
    const toRuntime = registry?.get(toInstance);
    const fromCore = fromRuntime?.harness.core;
    const toCore = toRuntime?.publication().active()
      ? toRuntime.harness.core
      : undefined;
    // Deliver the in-place index.patch upsert BEFORE transcript.invalidated.
    this.index.flush();
    for (const id of unique) {
      this.#journal.clear(id);
      this.collapsedParts?.deleteSession(id);
      for (const c of this.#connections) c.sessionCursors.delete(id);
      const bound = this.#bound.get(id);
      const count = this.#effectiveCount(id);
      const inHandover = this.#handovers.has(id);
      if (bound && (bound === fromCore || bound.instanceID === fromInstance)) {
        this.#bound.delete(id);
        try {
          bound.subscriptions(id, 0);
        } catch (cause) {
          this.#subscriptionFailure(cause);
        }
      }
      fromRuntime?.releaseSessionTranscript(id);
      const version = toRuntime?.transcript?.invalidate?.(id)?.version ??
        { generation: 0, revision: 0 };
      const toOwner = toCore
        ? this.rpc.context.sessionReads.subscribedOwner(id) ?? toCore
        : undefined;
      if (inHandover) {
        if (toOwner?.resumeTranscript) {
          this.#bound.set(id, toOwner);
          try {
            toOwner.subscriptions(id, count || 1);
          } catch (cause) {
            this.#subscriptionFailure(cause);
          }
        } else {
          clearTimeout(this.#handovers.get(id));
          this.#handovers.delete(id);
          this.#counts.delete(id);
        }
      } else if (count > 0 && toOwner) {
        this.#bound.set(id, toOwner);
        try {
          toOwner.subscriptions(id, count);
        } catch (cause) {
          this.#subscriptionFailure(cause);
        }
      }
      this.#fanout({
        t: "transcript.invalidated",
        sessionID: id,
        instanceID: toInstance,
        fromInstanceID: fromInstance,
        reason: "owner-changed",
        version,
      }, (c) => c.welcomed && c.sessions.has(id));
    }
  }
  #fanout(
    frame: ServerFrame,
    accepts: (connection: Connection) => boolean,
  ): number {
    let serialized: string | undefined;
    let recipients = 0;
    for (const connection of this.#connections) {
      if (!accepts(connection) || !connection.open()) {
        continue;
      }
      this.#beforeFrame(connection, frame);
      if (serialized === undefined) {
        const start = performance.now();
        serialized = JSON.stringify(frame);
        this.diagnostics?.(`serialize:${frame.t}`, performance.now() - start);
      }
      if (isInboxBulk(frame)) {
        connection.inbox.offer([serialized], frame.t === "inbox.snapshot");
      } else connection.outbox.immediate(serialized);
      recipients++;
    }
    return recipients;
  }
  connection(state: HarnessState): void {
    this.harnessState = state;
    const primary = this.rpc.context.sessionReads.instances?.default;
    if (primary) primary.connectionState = state;
    for (const source of this.sources) source.connection?.(state);
    this.publishHarness();
  }
  instanceConnection(instance: string, state: HarnessState): void {
    const registry = this.rpc.context.sessionReads.instances;
    const target = registry?.get(instance);
    if (target) target.connectionState = state;
    for (const source of this.sources) {
      source.instanceConnection?.(instance, state);
    }
    if (target && target !== registry?.default) this.publishHarness(instance);
  }
  publishHarness(instance?: string): void {
    const registry = this.rpc.context.sessionReads.instances;
    if (instance !== undefined && registry && !registry.get(instance)) return;
    this.broadcast(this.#harnessFrame(instance));
  }
  publishRoster(): void {
    const roster = this.#harnessRoster();
    if (!roster) return;
    this.broadcast({ ...this.#harnessFrame(), roster });
  }
  #harnessRoster(): HarnessRoster | undefined {
    const registry = this.rpc.context.sessionReads.instances;
    if (!registry) return;
    return {
      default: registry.default.descriptor.id,
      instances: [
        ...[...registry.values()].map((instance) => this.#describe(instance)),
        ...registry.unavailable.values(),
      ],
    };
  }
  #describe(instance: InstanceRuntime): HarnessInstance {
    const { descriptor, harness } = instance;
    const containerTerminal = harness.capabilities.containerTerminal?.status();
    return {
      id: descriptor.id,
      label: instanceLabel(descriptor),
      ...(descriptor.displayName === undefined
        ? {}
        : { displayName: descriptor.displayName }),
      ...(descriptor.profileID === undefined
        ? {}
        : { profileID: descriptor.profileID }),
      ...(descriptor.adapterKind === undefined
        ? {}
        : { adapterKind: descriptor.adapterKind }),
      ...(instance.container
        ? { place: descriptor.profileID ?? descriptor.id }
        : {}),
      kind: descriptor.kind,
      version: harness.core.version,
      status: !instance.container || instance.container.status === "running"
        ? instance.connectionState
        : instance.container.status === "starting"
        ? "connecting"
        : "reconnecting",
      ...(instance.connectionState === "unavailable" &&
          instance.connectionProblem &&
          (!instance.container || instance.container.status === "running")
        ? { problem: instance.connectionProblem }
        : {}),
      ...(instance.container ? { container: instance.container } : {}),
      ...(instance.historyPending ? { historyPending: true as const } : {}),
      ...(harness.capabilities.providers
        ? { providerGeneration: instance.providerGeneration }
        : {}),
      capabilities: [
        ...new Set([
          ...capabilityNames(harness.capabilities),
          ...(instance === this.rpc.context.sessionReads.instances?.default
            ? this.rpc.capabilities
            : []),
        ]),
      ],
      ...(containerTerminal ? { containerTerminal } : {}),
    };
  }
  #harnessFrame(instance?: string): Extract<ServerFrame, { t: "harness" }> {
    const registry = this.rpc.context.sessionReads.instances;
    const target = instance === undefined
      ? registry?.default
      : registry?.get(instance);
    const containerTerminal = this.backend.capabilities.containerTerminal
      ?.status();
    return {
      t: "harness",
      state: this.harnessState,
      ...(containerTerminal ? { containerTerminal } : {}),
      ...(target ? { target: this.#describe(target) } : {}),
    };
  }
  #labelScope(id: string) {
    return {
      instance: this.index.sessionInstance(id),
      directory: this.index.getMetadata(id)?.directory,
    };
  }
  #effectiveCount(id: string): number {
    return (this.#counts.get(id) ?? 0) + (this.#armedLeases.has(id) ? 1 : 0);
  }
  #acquireArmedLease(id: string): void {
    if (this.#closed || this.#armedLeases.has(id)) return;
    if (!shouldHoldArmedSubscription(this.promptResponses.isArmed(id))) return;
    this.#armedLeases.add(id);
    if (this.#handovers.has(id)) {
      clearTimeout(this.#handovers.get(id));
      this.#handovers.delete(id);
      this.#counts.delete(id);
      return;
    }
    try {
      this.#updateSubscription(id, this.#effectiveCount(id));
    } catch (cause) {
      this.#subscriptionFailure(cause);
    }
  }
  /** Reap idle expired armed windows and settled watermarks on schedule. */
  maintenance(): void {
    if (this.#closed) return;
    this.promptResponses.pruneExpired();
  }
  #releaseArmedLease(id: string, settled: boolean): void {
    if (!this.#armedLeases.delete(id) || this.#closed) return;
    const clients = this.#counts.get(id) ?? 0;
    if (clients > 0) {
      try {
        this.#updateSubscription(id, clients);
      } catch (cause) {
        this.#subscriptionFailure(cause);
      }
      return;
    }
    if (settled && this.#bound.get(id)?.resumeTranscript) {
      if (!this.#handovers.has(id)) {
        const expiry = setTimeout(() => {
          this.#handovers.delete(id);
          if (this.#effectiveCount(id) > 0) return;
          try {
            this.#updateSubscription(id, 0);
          } catch (cause) {
            this.#subscriptionFailure(cause);
          }
        }, this.requests.policy.silencems);
        this.#handovers.set(id, expiry);
      }
      return;
    }
    try {
      this.#updateSubscription(id, 0);
    } catch (cause) {
      this.#subscriptionFailure(cause);
    }
  }
  #bridgeConnectionGap(
    sessionID: string,
    cursor: ConnectionSessionCursor,
    currentClock: ContentClock,
    liveEvent: ContentOp,
  ): readonly import("@otk/protocol").ClockedContent[] | undefined {
    if (!cursor.lastFullClock) return undefined;
    let bridged = this.#journal.sliceContiguous(
      sessionID,
      cursor.lastFullClock,
      currentClock,
    );
    if (bridged === undefined) {
      if (!cursor.version) return undefined;
      const delta = this.#bound.get(sessionID)?.resumeTranscript?.(sessionID, {
        clock: cursor.lastFullClock,
        version: cursor.version,
      });
      if (!delta) return undefined;
      const labeled = this.helperStartLabels && delta.events.length
        ? this.helperStartLabels.events(
          this.#labelScope(sessionID),
          delta.events,
        )
        : delta.events;
      const events = this.originsByMessageIDs
        ? withEventOrigins(labeled, this.originsByMessageIDs)
        : labeled;
      bridged = selectGapBridgeEvents({
        lastFullClock: cursor.lastFullClock,
        currentClock,
        candidates: events,
      });
    }
    if (bridged === undefined) return undefined;
    return collapseBridgedContentEvents(
      sessionID,
      bridged,
      liveEvent,
      this.collapsedParts,
    );
  }
  notePromptActivity(
    method: string,
    sessionID: string,
    options?: { promptMessageID?: string; intentKey?: string },
  ): void {
    if (!isPromptContinuationMethod(method)) return;
    const status = this.index.getMetadata(sessionID)?.status;
    this.promptResponses.arm(sessionID, {
      promptMessageID: options?.promptMessageID,
      intentKey: options?.intentKey,
      continuation: !isPromptAdmissionMethod(method),
      sessionBusy: status === "busy" || status === "retry",
    });
    this.#acquireArmedLease(sessionID);
  }
  content(sessionID: string, event: ContentOp, clock?: ContentClock): void {
    // Attention routed to an ancestor depends on the child's metadata. Publish
    // that authority before the event, including newly acquired scoped entries.
    const attention = isAttentionOp(event);
    if (attention) this.index.flush();
    const recipients = attention
      ? [sessionID, ...this.index.ancestors(sessionID)]
      : [sessionID];
    const armed = this.promptResponses.isArmed(sessionID);
    let labeledEvent: ContentOp | undefined;
    const resolveLabeled = (): ContentOp =>
      labeledEvent ??= this.helperStartLabels?.event(
        () => this.#labelScope(sessionID),
        event,
      ) ?? event;
    invalidateStaleCollapsedParts(sessionID, event, this.collapsedParts);
    let collapsedEvent: ContentOp | undefined;
    const resolveCollapsed = (): ContentOp =>
      collapsedEvent ??= collapseLiveContentEvent(
        sessionID,
        resolveLabeled(),
        this.collapsedParts,
      );
    let fullFrame: Extract<ServerFrame, { t: "content" }> | undefined;
    let serializedFull: string | undefined;
    let collapsedFrame: Extract<ServerFrame, { t: "content" }> | undefined;
    let serializedCollapsed: string | undefined;
    let headFrame: ContentHeadFrame | undefined;
    let serializedHead: string | undefined;
    const headKey = `content.head:${sessionID}`;
    const orderedKey = `content:${sessionID}`;
    const ensureHead = (c: Connection): string => {
      if (!headFrame) {
        const messageID = contentEventMessageID(event);
        headFrame = {
          t: "content.head",
          sessionID,
          ...(clock ? { clock } : {}),
          ...(messageID ? { messageID } : {}),
          updatedAt: Date.now(),
        };
      }
      this.#beforeFrame(c, headFrame);
      if (serializedHead === undefined) {
        const start = performance.now();
        serializedHead = JSON.stringify(headFrame);
        this.diagnostics?.(
          "serialize:content.head",
          performance.now() - start,
        );
      }
      return serializedHead;
    };
    const ensureCollapsed = (c: Connection): string => {
      if (!collapsedFrame) {
        collapsedFrame = {
          t: "content",
          sessionID,
          event: resolveCollapsed(),
          ...(clock ? { clock } : {}),
        };
      }
      this.#beforeFrame(c, collapsedFrame);
      if (serializedCollapsed === undefined) {
        const start = performance.now();
        serializedCollapsed = JSON.stringify(collapsedFrame);
        this.diagnostics?.("serialize:content", performance.now() - start);
      }
      return serializedCollapsed;
    };
    const markHead = (c: Connection) => {
      if (clock) {
        const prev = c.sessionCursors.get(sessionID);
        c.sessionCursors.set(sessionID, {
          lastFullClock: prev?.lastFullClock,
          version: prev?.version,
          omitted: true,
        });
      }
      c.outbox.coalesced(headKey, ensureHead(c));
    };
    let fullDelivered = 0;
    let headDelivered = 0;
    const headReasons: ("unarmed" | "gap-unbridgeable" | "outbox-overflow")[] =
      [];
    for (const c of this.#connections) {
      if (
        !c.welcomed || !c.open() ||
        !recipients.some((id) => c.sessions.has(id))
      ) continue;
      const selected = sessionID === c.view.selected;
      const tier = c.contentHead
        ? classifyContentDelivery({
          sessionID,
          selectedSessionID: c.view.selected,
          armed,
          event,
        })
        : "full";
      if (tier === "drop") continue;
      if (tier === "full") {
        const urgentFull = !c.contentHead || selected || attention;
        if (urgentFull) {
          // Preserve one ordered per-session sequence across background -> selected transitions.
          if (!attention) c.outbox.promoteOrdered(orderedKey);
          const prev = clock && !attention
            ? c.sessionCursors.get(sessionID)
            : undefined;
          if (prev?.omitted && selected && clock) {
            const bridge = this.#bridgeConnectionGap(
              sessionID,
              prev,
              clock,
              resolveLabeled(),
            );
            if (bridge !== undefined) {
              for (const missed of bridge) {
                const bridgeFrame: Extract<ServerFrame, { t: "content" }> = {
                  t: "content",
                  sessionID,
                  event: missed.event,
                  clock: missed.clock,
                };
                this.#beforeFrame(c, bridgeFrame);
                c.outbox.immediate(JSON.stringify(bridgeFrame));
              }
              c.outbox.cancelCoalesced(headKey);
              c.sessionCursors.set(sessionID, {
                lastFullClock: { ...clock },
                version: prev.version,
                omitted: false,
              });
            }
          }
          if (!fullFrame) {
            fullFrame = {
              t: "content",
              sessionID,
              event: resolveLabeled(),
              ...(clock ? { clock } : {}),
            };
          }
          this.#beforeFrame(c, fullFrame);
          if (serializedFull === undefined) {
            const start = performance.now();
            serializedFull = JSON.stringify(fullFrame);
            this.diagnostics?.("serialize:content", performance.now() - start);
          }
          c.outbox.immediate(serializedFull);
          if (clock && !attention) {
            const current = c.sessionCursors.get(sessionID);
            if (!current?.omitted) {
              c.sessionCursors.set(sessionID, {
                lastFullClock: { ...clock },
                version: current?.version,
                omitted: false,
              });
            }
          }
          fullDelivered++;
        } else {
          const cursor = c.sessionCursors.get(sessionID);
          if (cursor?.omitted) {
            const bridge = clock
              ? this.#bridgeConnectionGap(
                sessionID,
                cursor,
                clock,
                resolveLabeled(),
              )
              : undefined;
            if (bridge === undefined) {
              headReasons.push("gap-unbridgeable");
              markHead(c);
              headDelivered++;
              continue;
            }
            const batch: string[] = [];
            for (const missed of bridge) {
              const bridgeFrame: Extract<ServerFrame, { t: "content" }> = {
                t: "content",
                sessionID,
                event: missed.event,
                clock: missed.clock,
              };
              this.#beforeFrame(c, bridgeFrame);
              batch.push(JSON.stringify(bridgeFrame));
            }
            batch.push(ensureCollapsed(c));
            if (!c.outbox.orderedBatch(orderedKey, batch)) {
              headReasons.push("outbox-overflow");
              markHead(c);
              headDelivered++;
              continue;
            }
            c.outbox.cancelCoalesced(headKey);
            c.sessionCursors.set(sessionID, {
              lastFullClock: clock ? { ...clock } : cursor.lastFullClock,
              version: cursor.version,
              omitted: false,
            });
            fullDelivered++;
          } else {
            const serialized = ensureCollapsed(c);
            const compactKey = clock
              ? undefined
              : canCompactUnclockedOrdered(event);
            if (!c.outbox.ordered(orderedKey, serialized, compactKey)) {
              headReasons.push("outbox-overflow");
              markHead(c);
              headDelivered++;
              continue;
            }
            if (clock) {
              c.sessionCursors.set(sessionID, {
                lastFullClock: { ...clock },
                version: cursor?.version,
                omitted: false,
              });
            }
            fullDelivered++;
          }
        }
      } else {
        headReasons.push("unarmed");
        markHead(c);
        headDelivered++;
      }
    }
    if (clock && !attention) {
      this.#journal.record(sessionID, clock, resolveCollapsed());
    }
    const observation = this.promptResponses.observeContent(
      sessionID,
      event,
      this.index.getMetadata(sessionID)?.status,
      clock,
    );
    const deliveryReason = formatContentDeliveryReason({
      headRecipients: headDelivered,
      headReasons,
      lastRetireReason: this.promptResponses.lastRetireReason(sessionID),
      observation,
    });
    const totalDelivered = fullDelivered + headDelivered;
    const deliveredTier = resolveDeliveryTier(fullDelivered, headDelivered);
    this.contentDelivery.record({
      sessionID,
      operation: event.op,
      clock,
      state: "sent",
      recipients: totalDelivered,
      ...(deliveredTier ? { tier: deliveredTier } : {}),
      fullRecipients: fullDelivered,
      headRecipients: headDelivered,
      ...(deliveryReason ? { reason: deliveryReason } : {}),
      ...(event.op === "message.upsert" ? { messageID: event.message.id } : {}),
    });
  }
  #subscribe(
    c: Connection,
    id: string,
    enabled: boolean,
    options?: { detached?: true; resumed?: boolean },
  ): void {
    if (enabled === c.sessions.has(id)) return;
    if (enabled) c.sessions.add(id);
    else {
      c.sessions.delete(id);
      c.sessionCursors.delete(id);
      c.outbox.cancelOrdered(`content:${id}`);
      c.outbox.cancelCoalesced(`transcript.resume:${id}`);
      c.outbox.cancelCoalesced(`content.head:${id}`);
    }
    if (enabled && this.#handovers.has(id)) {
      clearTimeout(this.#handovers.get(id));
      this.#handovers.delete(id);
      const prev = this.#counts.get(id) ?? 0;
      this.#counts.set(id, prev || 1);
      return; // transfer the existing native subscription without retiring its epoch
    }
    const count = Math.max(0, (this.#counts.get(id) ?? 0) + (enabled ? 1 : -1));
    if (
      count === 0 && !this.#armedLeases.has(id) && options?.detached &&
      !this.#closed && c.transcriptResume &&
      this.#bound.get(id)?.resumeTranscript
    ) {
      const expiry = setTimeout(() => {
        this.#handovers.delete(id);
        this.#counts.delete(id);
        if (this.#effectiveCount(id) > 0) return;
        try {
          this.#updateSubscription(id, 0);
        } catch (cause) {
          this.#subscriptionFailure(cause);
        }
      }, this.requests.policy.silencems);
      this.#handovers.set(id, expiry);
      return;
    }
    if (count) this.#counts.set(id, count);
    else this.#counts.delete(id);
    try {
      this.#updateSubscription(id, this.#effectiveCount(id), options?.resumed);
    } catch (cause) {
      this.#subscriptionFailure(cause);
      throw cause;
    }
  }
  #updateSubscription(id: string, count: number, resumed?: boolean): void {
    if (count === 0) this.#journal.clear(id);
    const owner = this.#bound.get(id) ??
      (count ? this.rpc.context.sessionReads.subscribedOwner(id) : undefined);
    if (!owner) return;
    if (count) this.#bound.set(id, owner);
    else this.#bound.delete(id);
    owner.subscriptions(id, count, resumed);
    for (const source of this.sources) source.subscriptions?.(id, count);
  }
  retireInstanceSubscriptions(instance: InstanceRuntime): void {
    for (const [id, binding] of this.#bound) {
      if (binding.instanceID !== instance.descriptor.id) continue;
      try {
        this.#updateSubscription(id, 0);
      } catch (cause) {
        this.#subscriptionFailure(cause);
      }
    }
  }
  #bindAdmittedSubscription(id: string): void {
    // A subscription can publish synchronously. Let the row settle first.
    queueMicrotask(() => {
      const count = this.#effectiveCount(id);
      if (this.#closed || !count || this.#bound.has(id)) return;
      try {
        this.#updateSubscription(id, count);
      } catch (cause) {
        this.#subscriptionFailure(cause);
      }
    });
  }
  #subscriptionFailure(cause: unknown): void {
    publicFailure(
      cause,
      (id, error) =>
        this.requests.diagnostic?.("session.subscriptions", id, error),
    );
  }
  accept(ws: WebSocket, controlHeartbeat = false): void {
    if (this.#closed) {
      ws.close(1001, "server stopping");
      return;
    }
    const open = () => ws.readyState === WebSocket.OPEN;
    const policy = this.requests.policy;
    const retire = (reason: string) => {
      try {
        ws.close(4001, reason);
      } finally {
        dispose();
      }
    };
    const inbox = new InboxDelivery({
      wake: () => c.outbox.bulkAvailable(),
      rebaseline: () => void snapshotRunner.run("onlyInbox"),
      watchCredit: () => {
        const timer = setTimeout(
          () => retire("Inbox credit unavailable"),
          policy.silencems,
        );
        return () => clearTimeout(timer);
      },
    });
    const deliveryLimits = armedDeliveryLimits(this.messages);
    const c: Connection = {
      open,
      inbox,
      disconnect: (code, reason) => ws.close(code, reason),
      outbox: new ConnectionOutbox({
        open,
        bufferedAmount: () => ws.bufferedAmount,
        bufferedBulkLimit: INBOX_PACKET_BYTES,
        maxOrderedOps: deliveryLimits.maxOrderedOps,
        maxOrderedBytes: deliveryLimits.maxOrderedBytes,
        send: (packet) =>
          ws.send(encodeWirePacket(packet, c.compressGzip === true)),
        nextBulk: () => inbox.pull(),
        defer: (run, blocked) => {
          const timer = setTimeout(run, blocked ? 10 : 0);
          return () => clearTimeout(timer);
        },
      }),
      welcomed: false,
      principal: "",
      sessions: new Set(),
      sessionCursors: new Map(),
      view: { epoch: 0, crumbs: [], rows: [] },
      index: undefined as unknown as IndexView,
      sources: [],
      close: () => dispose(),
    };
    this.#connections.add(c);
    const controller = new AbortController(), releases = new Set<() => void>();
    c.index = new IndexView(
      this.index,
      () => c.view,
      (view) => this.sources.flatMap((source) => source.keys?.(view) ?? []),
      (frame, rows) => {
        this.#send(c, frame);
        for (const source of c.sources) source.entriesChanged?.(rows);
      },
      (entry, view) =>
        this.sources.reduce(
          (value, source) => source.project?.(value, view) ?? value,
          entry,
        ),
    );
    releases.add(() => c.index.close());
    const socketID = crypto.randomUUID();
    const leaseView = () => c.view;
    const entries = () => c.index.ids();
    c.sources = this.sources.map((source) =>
      source.open?.(leaseView, socketID, entries) ?? source
    );
    for (let n = 0; n < c.sources.length; n++) {
      if (!this.sources[n].open) continue;
      const source = c.sources[n];
      releases.add(source.listen((frame) => {
        if (!c.welcomed) return;
        c.index.refresh();
        this.#send(c, { ...frame, epoch: c.view.epoch });
      }));
      if (source.close) {
        releases.add(() => {
          this.#trackLeaseClose(source.close!());
        });
      }
    }
    let hasInboxSnapshot = false;
    let inboxSnapshotDirectory: string | undefined;
    const snapshotInboxSources = new WeakSet<FrameSource>();
    const executeSnapshotPass = async (
      mode: SnapshotMode,
    ): Promise<SnapshotPassResult> => {
      const onlyInbox = mode === "onlyInbox";
      const skipInbox = mode === "skipInbox" && !inbox.needsRebaseline;
      const epoch = c.view.epoch;
      const directory = c.view.directory;
      const current = () =>
        !controller.signal.aborted && c.view.epoch === epoch;
      let stagedLegacy = false, legacySent = false, othersInstalled = false;
      const ready = () => {
        if (
          current() && !onlyInbox && othersInstalled &&
          (!stagedLegacy || legacySent)
        ) this.#send(c, { t: "view.ready", epoch });
      };
      const offer = (wire: InboxWire) => {
        hasInboxSnapshot = true;
        inboxSnapshotDirectory = directory;
        this.#flushProjectFrames(c);
        if (!inbox.credited && !onlyInbox) stagedLegacy = true;
        inbox.offer(
          wire,
          true,
          stagedLegacy
            ? () => {
              legacySent = true;
              ready();
            }
            : undefined,
        );
      };
      try {
        for (const source of c.sources) {
          if (source.inboxSnapshot) {
            if (skipInbox) continue;
            await source.inboxSnapshot(controller.signal, (wire) => {
              if (current()) offer(wire);
            });
            if (!current()) return { superseded: true };
            continue;
          }
          if (
            !source.snapshot ||
            (onlyInbox && !snapshotInboxSources.has(source))
          ) continue;
          const frame = await source.snapshot(controller.signal);
          if (!current()) return { superseded: true };
          if (frame.t === "inbox.snapshot") {
            snapshotInboxSources.add(source);
            if (!skipInbox) offer([JSON.stringify({ ...frame, epoch })]);
          } else if (!onlyInbox) {
            this.#send(c, { ...frame, epoch });
          }
        }
        othersInstalled = true;
        ready();
        return { superseded: false };
      } catch (cause) {
        if (!current()) return { superseded: true };
        publicFailure(
          cause,
          (id, error) => this.requests.diagnostic?.("view.snapshot", id, error),
        );
        // The baseline is incomplete. Retire its leases and let the client
        // reconnect through its ordinary recovery path, never acknowledge it.
        retire("View snapshot unavailable");
        return { superseded: false };
      }
    };
    const snapshotRunner = createConnectionSnapshots({
      aborted: () => controller.signal.aborted,
      needsRebaseline: () => inbox.needsRebaseline,
      execute: executeSnapshotPass,
    });
    let selectionGeneration = 0;
    const changed = () => {
      for (const source of c.sources) source.viewChanged?.();
    };
    const settle = () => {
      if (controller.signal.aborted || c.view.pageSettled) return;
      c.view = { ...c.view, pageSettled: true };
      this.requests.coordinator.cancelTranscriptResume(recipient);
      changed();
    };
    const lease = {
      id: socketID,
      view: leaseView,
      entries,
      signal: controller.signal,
      firstPage(sessionID: string) {
        const generation = selectionGeneration;
        return () => {
          if (
            generation === selectionGeneration && c.view.selected === sessionID
          ) settle();
        };
      },
      defer(release: () => void) {
        if (controller.signal.aborted) release();
        else releases.add(release);
        return () => {
          releases.delete(release);
        };
      },
      publish: (frame: ServerFrame) => this.#send(c, frame),
    };
    const recipient: RequestRecipient = {
      send: (event) => this.#send(c, event),
      lease,
    };
    let principal = "", welcoming = false;
    const helloDeadline = setTimeout(() => {
      if (!c.welcomed) ws.close(1008, "hello required");
    }, this.requests.helloms);
    const ping = setInterval(() => this.#send(c, { t: "ping" }), policy.pingms);
    const silent = () => ws.close(1001, "heartbeat timeout");
    let socketHeartbeat = false;
    let silenceDeadline: ReturnType<typeof setTimeout> | undefined = setTimeout(
      silent,
      policy.silencems,
    );
    const refresh = () => {
      clearTimeout(silenceDeadline);
      if (!socketHeartbeat) {
        silenceDeadline = setTimeout(silent, policy.silencems);
      }
    };
    const dispose = () => {
      if (!this.#connections.delete(c)) return;
      inbox.close();
      c.outbox.close();
      clearTimeout(helloDeadline);
      clearTimeout(silenceDeadline);
      clearInterval(ping);
      controller.abort();
      this.requests.coordinator.detach(recipient);
      const errors: unknown[] = [];
      for (const release of releases) {
        try {
          release();
        } catch (error) {
          errors.push(error);
        }
      }
      releases.clear();
      for (const id of c.sessions) {
        try {
          this.#subscribe(c, id, false, { detached: true });
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, "Session unsubscribe failed");
      }
    };
    ws.onclose = dispose;
    ws.onmessage = async (event) => {
      if (!this.#connections.has(c)) return;
      let ref: RequestRef | undefined;
      try {
        if (typeof event.data !== "string") {
          throw new HarnessError("frame", "Invalid frame");
        }
        const raw = object(parseJson(event.data)),
          frame = raw as unknown as ClientFrame;
        if (frame.t === "request") ref = requestRef(raw.ref);
        try {
          checkClientFrameSize(event.data);
        } catch (cause) {
          const failure = new ExecutionFailure({
            code: "request.payload-too-large",
            retry: "new-intent",
            facts: { reason: "This request's input exceeds the size limit." },
          });
          failure.cause = cause;
          throw failure;
        }
        refresh();
        if (!c.welcomed) {
          if (frame.t !== "hello" || frame.protocol !== PROTOCOL_VERSION) {
            // Keep this envelope stable: already-open older bundles understand it.
            this.#send(c, {
              t: "error",
              code: "protocol",
              reason: "client-outdated",
              protocol: PROTOCOL_VERSION,
              build: this.requests.server.build,
            });
            ws.close(1000, "OTK was updated");
            return;
          }
          if (welcoming) return;
          if (raw.view !== undefined) c.view = viewLease(object(raw.view));
          if (raw.attentionWatermark !== undefined) {
            if (
              !Number.isSafeInteger(raw.attentionWatermark) ||
              Number(raw.attentionWatermark) < 0
            ) {
              throw new HarnessError("params", "Invalid attention watermark");
            }
            if (c.view.attentionWatermark === undefined) {
              c.view = {
                ...c.view,
                attentionWatermark: Number(raw.attentionWatermark),
              };
            }
          }
          welcoming = true;
          socketHeartbeat = controlHeartbeat && frame.socketHeartbeat === true;
          if (socketHeartbeat) clearTimeout(silenceDeadline);
          if (frame.transcriptResume === true) c.transcriptResume = true;
          if (frame.contentHead === true) c.contentHead = true;
          if (frame.clientPing === true) c.clientPing = true;
          if (frame.compress === "gzip") c.compressGzip = true;
          inbox.credited = frame.inboxFlow === true;
          principal = c.principal = this.requests.identity();
          const identity = await requestFingerprint(`principal:${principal}`);
          if (!this.#connections.has(c)) return;
          this.requests.requested?.();
          selectionGeneration++;
          changed();
          this.index.flush();
          c.welcomed = true;
          clearTimeout(helloDeadline);
          const roster = this.#harnessRoster();
          const serverName = this.requests.server.name?.trim() || undefined;
          this.#send(c, {
            t: "welcome",
            protocol: PROTOCOL_VERSION,
            viewAcknowledgements: true,
            transcriptReadOutcomes: true,
            transcriptBodyDigests: true,
            ...(inbox.credited ? { inboxFlow: true } : {}),
            ...(c.transcriptResume ? { transcriptResume: true } : {}),
            ...(c.contentHead ? { contentHead: true } : {}),
            ...(c.clientPing ? { clientPing: true } : {}),
            messages: this.messages,
            ...(this.requests.hydrationSettings
              ? { hydrationSettings: this.requests.hydrationSettings }
              : {}),
            ...(roster ? { roster } : {}),
            ...(this.requests.attachments
              ? {
                attachments: {
                  ...this.requests.attachments,
                  uploadbytes: MAX_UPLOAD_BYTES,
                },
              }
              : {}),
            requests: {
              window: this.requests.coordinator.window(),
              policy,
              principal: identity,
            },
            sidecar: {
              version: SIDECAR_VERSION,
              build: this.requests.server.build,
              instance: this.requests.server.instance,
              ...(serverName ? { name: serverName } : {}),
              ...(serverName && this.requests.server.nameConfigured
                ? { nameConfigured: true as const }
                : {}),
              harness: {
                kind: this.backend.core.kind,
                version: this.backend.core.version,
                url: this.url,
                capabilities: [
                  ...new Set([
                    ...capabilityNames(this.backend.capabilities),
                    ...this.rpc.capabilities,
                  ]),
                ],
              },
            },
          });
          this.#send(c, this.#harnessFrame());
          c.index.snapshot();
          this.#send(c, this.#prefsFrame());
          await snapshotRunner.run("full");
          return;
        }
        if (
          frame.t === "ping" && typeof frame.id === "number" &&
          Number.isSafeInteger(frame.id)
        ) {
          this.#send(c, { t: "pong", id: frame.id });
          return;
        }
        if (frame.t === "pong") return;
        if (frame.t === "inbox.applied") {
          if (Number.isSafeInteger(frame.credit) && frame.credit > 0) {
            inbox.applied(frame.credit);
          }
          return;
        }
        if (frame.t === "transcript.paint-failed") {
          const witness = transcriptPaintWitness(raw.witness);
          if (
            witness && witness.sessionID === c.view.selected &&
            (c.sessions.has(witness.sessionID) ||
              this.index.get(witness.sessionID)) &&
            !this.#paintWitnesses.has(witness.sessionID)
          ) {
            this.#paintWitnesses.add(witness.sessionID);
            console.warn(
              `Transcript paint invariant violated ${JSON.stringify(witness)}`,
            );
          }
          return;
        }
        if (frame.t === "view.settled") {
          if (
            !Number.isSafeInteger(frame.epoch) || !isSessionID(frame.sessionID)
          ) {
            throw new HarnessError("params", "Invalid first-page settlement");
          }
          if (
            frame.epoch === c.view.epoch && frame.sessionID === c.view.selected
          ) {
            c.sessionCursors.delete(frame.sessionID);
            settle();
          }
          return;
        }
        if (frame.t === "index.applied") {
          if (
            !Number.isSafeInteger(frame.epoch) ||
            !Number.isSafeInteger(frame.rev) || frame.epoch < 0 || frame.rev < 0
          ) {
            throw new HarnessError("params", "Invalid applied index revision");
          }
          c.index.applied(frame.epoch, frame.rev);
          return;
        }
        if (frame.t === "view") {
          const next = viewLease(raw);
          this.requests.requested?.();
          if (next.epoch <= c.view.epoch) return;
          this.index.flush();
          if (next.selected !== c.view.selected) {
            selectionGeneration++;
            this.requests.coordinator.cancelTranscriptResume(recipient);
            if (next.selected) {
              c.outbox.promoteOrdered(`content:${next.selected}`);
              c.outbox.promoteCoalesced(`transcript.resume:${next.selected}`);
              c.outbox.promoteCoalesced(`content.head:${next.selected}`);
            }
          }
          c.view = {
            ...next,
            pageSettled: next.selected === c.view.selected &&
              c.view.pageSettled,
          };
          this.requests.coordinator.transcriptFactsChanged(recipient);
          const runInbox = shouldRunInboxSnapshot(
            hasInboxSnapshot,
            inboxSnapshotDirectory,
            next.directory,
            inbox.needsRebaseline,
          );
          changed();
          c.index.refresh();
          await snapshotRunner.run(runInbox ? "full" : "skipInbox");
        } else if (frame.t === "subscribe" || frame.t === "unsubscribe") {
          const id = sessionID(raw)!;
          this.requests.requested?.();
          if (frame.t === "unsubscribe") {
            this.requests.coordinator.cancelTranscriptResume(recipient, id);
          }
          let resumed = false;
          if (
            frame.t === "subscribe" && raw.from !== undefined &&
            c.transcriptResume
          ) {
            const from = transcriptPosition(raw.from);
            const delta = from &&
              this.#bound.get(id)?.resumeTranscript?.(id, from);
            const decision = classifyResumeDelivery({
              sessionID: id,
              selectedSessionID: c.view.selected,
              contentHead: c.contentHead === true,
              armed: this.promptResponses.isArmed(id) ||
                this.promptResponses.shouldResumeAfterSettlement(
                  id,
                  from?.clock,
                ),
              delta,
            });
            resumed = decision.kind === "resume" &&
              decision.delta !== undefined;
            if (decision.kind === "head-miss") {
              c.sessionCursors.set(id, {
                lastFullClock: from?.clock ? { ...from.clock } : undefined,
                version: from?.version,
                omitted: true,
              });
            } else if (resumed && decision.delta) {
              c.sessionCursors.set(id, {
                lastFullClock: { ...decision.delta.clock },
                version: from?.version,
                omitted: false,
              });
            } else {
              c.sessionCursors.delete(id);
            }
            if (resumed) {
              this.requests.coordinator.cancelTranscriptResume(recipient, id);
            } else if (from && id === c.view.selected && !c.view.pageSettled) {
              this.requests.coordinator.expectTranscriptResume(
                principal,
                recipient,
                id,
              );
            }
            if (decision.kind === "head-miss") {
              this.#sendCoalesced(c, `transcript.resume:${id}`, {
                t: "transcript.resume",
                sessionID: id,
              });
              this.#sendCoalesced(c, `content.head:${id}`, {
                t: "content.head",
                sessionID: id,
                clock: decision.clock,
                ...(decision.messageID
                  ? { messageID: decision.messageID }
                  : {}),
                updatedAt: Date.now(),
              });
            } else {
              // Use one synchronous cut for urgent resumes: no newer
              // publication can overtake this acknowledgement on the socket.
              let resumeDelta = decision.delta;
              if (resumeDelta && resumeDelta.events.length) {
                let events = this.helperStartLabels
                  ? this.helperStartLabels.events(
                    this.#labelScope(id),
                    resumeDelta.events,
                  )
                  : resumeDelta.events;
                if (this.originsByMessageIDs) {
                  const attributed = withEventOrigins(
                    events,
                    this.originsByMessageIDs,
                  );
                  if (attributed !== events) events = [...attributed];
                }
                if (c.contentHead && id !== c.view.selected) {
                  events = events.map((item) => {
                    const collapsed = collapseLiveContentEvent(id, item.event);
                    return collapsed === item.event
                      ? item
                      : { ...item, event: collapsed };
                  });
                }
                if (events !== resumeDelta.events) {
                  resumeDelta = { ...resumeDelta, events };
                }
              }
              const resumeFrame: ServerFrame = {
                t: "transcript.resume",
                sessionID: id,
                delta: resumeDelta,
              };
              if (decision.urgent) {
                this.#send(c, resumeFrame);
              } else {
                this.#sendCoalesced(c, `transcript.resume:${id}`, resumeFrame);
              }
            }
          }
          this.#subscribe(c, id, frame.t === "subscribe", { resumed });
        } else if (frame.t === "resnapshot") {
          this.requests.requested?.();
          c.index.snapshot();
        } else if (
          ["request", "request.resume", "request.release", "request.received"]
            .includes(frame.t)
        ) {
          if (frame.t !== "request.received") {
            if (frame.t === "request") {
              if (typeof raw.method !== "string") {
                throw new HarnessError("frame", "Invalid request method");
              }
              if (
                isPromptContinuationMethod(raw.method) &&
                raw.params !== null &&
                typeof raw.params === "object" &&
                !Array.isArray(raw.params)
              ) {
                const params = raw.params as Record<string, unknown>;
                const targetSessionID = typeof params.sessionID === "string" &&
                    isSessionID(params.sessionID)
                  ? params.sessionID
                  : typeof params.requestID === "string"
                  ? this.rpc.resolveSessionID({ resource: params.requestID })
                  : undefined;
                if (targetSessionID) {
                  this.notePromptActivity(raw.method, targetSessionID, {
                    promptMessageID: isPromptAdmissionMethod(raw.method) &&
                        typeof params.messageID === "string"
                      ? params.messageID
                      : undefined,
                    intentKey: ref?.key,
                  });
                }
              }
            } else {
              const refs = frame.t === "request.resume" ? raw.items : raw.refs;
              if (
                !Array.isArray(refs) ||
                refs.length > this.requests.policy.resumebatch
              ) {
                throw new HarnessError(
                  "frame",
                  "Invalid request control batch",
                );
              }
              for (const item of refs) {
                requestRef(
                  frame.t === "request.resume" ? object(item).ref : item,
                );
              }
            }
            this.requests.requested?.();
          }
          await this.requests.coordinator.accept(
            principal,
            frame as RequestControl,
            recipient,
          );
        } else throw new HarnessError("frame", "Unknown frame");
      } catch (cause) {
        if (ref) {
          this.#send(c, {
            t: "request.rejected",
            ref,
            error: publicFailure(
              cause,
              (id, error) =>
                this.requests.diagnostic?.("request.admission", id, error),
              { action: "request.admission" },
            ),
          });
        } else this.#send(c, { t: "error", code: "frame" });
      }
    };
  }
  #closeSyncParts(): {
    errors: unknown[];
    pending: Promise<unknown>[];
  } {
    const errors: unknown[] = [];
    const pending: Promise<unknown>[] = [];
    if (this.#closed) return { errors, pending };
    this.#closed = true;
    this.#armedLeases.clear();
    this.#journal.clear();
    this.promptResponses.clear();
    const attempt = (release: () => unknown) => {
      try {
        const result = release();
        if (
          result && typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          pending.push(Promise.resolve(result));
        }
      } catch (error) {
        errors.push(error);
      }
    };
    for (const stop of this.#stops.splice(0).reverse()) attempt(stop);
    for (const source of this.sources) attempt(() => source.close?.());
    for (const [id, timer] of this.#handovers) {
      clearTimeout(timer);
      this.#counts.delete(id);
      attempt(() => this.#updateSubscription(id, 0));
    }
    this.#handovers.clear();
    for (const c of this.#connections) {
      attempt(() => c.close());
      attempt(() => c.disconnect(1001, "server stopping"));
    }
    return { errors, pending };
  }
  close(): void {
    const { errors } = this.#closeSyncParts();
    if (errors.length) {
      throw new AggregateError(errors, "Connection cleanup failed");
    }
  }
  #trackLeaseClose(result: unknown): void {
    if (
      !result || typeof (result as PromiseLike<unknown>).then !== "function"
    ) return;
    const tracked: Promise<void> = Promise.resolve(result).then(
      () => {},
      (error) => {
        if (this.#closed) {
          this.#leaseCloseErrors.push(error);
        } else {
          publicFailure(
            error,
            (id, cause) =>
              this.requests.diagnostic?.("ws.lease.close", id, cause),
          );
        }
      },
    ).finally(() => {
      this.#pendingLeaseCloses.delete(tracked);
    });
    this.#pendingLeaseCloses.add(tracked);
  }
  /** Close connections and await async feature-source and lease cleanups (brokers, reapers, peers). */
  async closeAsync(): Promise<void> {
    const { errors, pending } = this.#closeSyncParts();
    const initial = [...pending, ...this.#pendingLeaseCloses];
    if (initial.length) {
      const settled = await Promise.allSettled(initial);
      for (const result of settled) {
        if (result.status === "rejected") errors.push(result.reason);
      }
    }
    while (this.#pendingLeaseCloses.size > 0) {
      await Promise.allSettled([...this.#pendingLeaseCloses]);
    }
    if (this.#leaseCloseErrors.length) {
      errors.push(...this.#leaseCloseErrors.splice(0));
    }
    if (errors.length) {
      throw new AggregateError(errors, "Connection cleanup failed");
    }
  }
}
