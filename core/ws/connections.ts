// SPDX-License-Identifier: LGPL-3.0-only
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
  ContentOp,
  HarnessInstance,
  HarnessState,
  HydrationSettings,
  IndexEntry,
  MessagePolicy,
  Preferences,
  ProgramsFrame,
  ProjectOrderFrame,
  RequestControl,
  RequestEvent,
  RequestRef,
  ServerFrame,
  TranscriptInvalidation,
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
  RequestResultContext,
} from "../requests/coordinator.ts";
import { startupFramePhase, type StartupPhase } from "../startup-phases.ts";
import { ExecutionFailure, publicFailure } from "../requests/failures.ts";
import type { InstanceRuntime } from "../instances.ts";
import type { SessionAdmission } from "../index/ownership.ts";
import { layoutCommits } from "../features/layout-commits.ts";
import type { HelperStartLabels } from "../features/helper-start-labels.ts";
import { ConnectionOutbox } from "./outbox.ts";
import { InboxDelivery, type InboxWire } from "./inbox-delivery.ts";

interface Connection {
  open(): boolean;
  disconnect(code: number, reason: string): void;
  outbox: ConnectionOutbox;
  inbox: InboxDelivery;
  welcomed: boolean;
  principal: string;
  hydration?: 1;
  transcriptResume?: true;
  rosterFramesReleased?: true;
  orderRevision?: number;
  programsRevision?: number;
  sessions: Set<string>;
  view: ViewLease;
  index: IndexView;
  sources: FrameSource[];
  close(): void;
}
export interface FrameSource {
  /** Native lifecycle, independent of browser connections and index publication. */
  connection?(state: HarnessState): void;
  /** Native lifecycle of one instance, for owner-scoped source leases. */
  instanceConnection?(instance: string, state: HarnessState): void;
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
  /** A configured alternate socket projection, selected only after hello. */
  openHydration?(view: () => ViewLease): FrameSource;
  keys?(view: ViewLease): readonly string[];
  project?(entry: IndexEntry, view: ViewLease): IndexEntry;
  snapshot?(signal?: AbortSignal): ServerFrame | Promise<ServerFrame>;
  /** One synchronous frame on negotiated scoped hello, before snapshots. */
  initialFrame?(): ServerFrame;
  /** Scoped view demand after its synchronous initial frame; publishes via owners. */
  prepareView?(signal: AbortSignal): Promise<void>;
  inboxSnapshot?(
    signal: AbortSignal,
    publish: (wire: InboxWire) => void,
  ): Promise<void>;
  listen(listener: (frame: ServerFrame) => void): () => void;
  close?(): void;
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
/** Socket recipients own delivery and leases, never action execution. */
export class Connections {
  readonly contentDelivery = new ContentDeliveryDiagnostics("fanout");
  #connections = new Set<Connection>();
  #counts = new Map<string, number>();
  #bound = new Map<string, HarnessCore>();
  #paintWitnesses = new Set<string>();
  /** Last-subscriber transport handover; explicit unsubscribe is immediate. */
  #handovers = new Map<string, ReturnType<typeof setTimeout>>();
  harnessState: HarnessState = "connecting";
  #stops: (() => void)[] = [];
  #closed = false;
  constructor(
    readonly backend: Harness,
    readonly index: IndexStore,
    readonly url: string,
    readonly prefs: Prefs<Preferences>,
    readonly rpc: RpcRegistry,
    readonly messages: MessagePolicy,
    readonly requests: ConnectionRequests & {
      server: Readonly<{ build: string; instance: string }>;
    },
    readonly sources: readonly FrameSource[] = [],
    readonly diagnostics?: SectionObserver,
    readonly helperStartLabels?: HelperStartLabels,
  ) {
    try {
      const ownership = rpc.context.sessionReads.ownership;
      if (ownership) {
        this.#stops.push(ownership.observeAdmission((id) => {
          if (!this.#counts.has(id)) return;
          // Adapter subscription replay can publish content synchronously. Bind
          // after admission and its enclosing index publication have returned.
          queueMicrotask(() => {
            const count = this.#counts.get(id);
            if (this.#closed || !count || this.#bound.has(id)) return;
            try {
              this.#updateSubscription(id, count);
            } catch (cause) {
              this.#subscriptionFailure(cause);
            }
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
        if (source.open || source.openHydration) continue;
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
  #flushProjectFrames(connection: Connection): void {
    if (
      !connection.welcomed || !connection.open() ||
      (connection.hydration === 1 && !connection.rosterFramesReleased)
    ) {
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
      frame.t !== "welcome" && frame.t !== "ping" && frame.t !== "error" &&
      frame.t !== "projects.order" && frame.t !== "programs"
    ) {
      this.#flushProjectFrames(connection);
    }
  }
  #sendRequestEvent(
    connection: Connection,
    event: RequestEvent,
    context?: RequestResultContext,
  ): void {
    const releaseRoster = connection.hydration === 1 &&
      !connection.rosterFramesReleased &&
      context?.resultFor("hydration.check")?.results.some(({ scope, kind }) =>
          scope.kind === "programsAndProjects" &&
          (kind === "changed" || kind === "unchanged" || kind === "unconfirmed")
        ) === true;
    this.#send(connection, event, releaseRoster);
  }
  #send(
    connection: Connection,
    frame: ServerFrame,
    releaseRoster = false,
  ): void {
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
      if (releaseRoster) {
        // The correlated answer has been sent; release the current authority.
        connection.rosterFramesReleased = true;
        this.#flushProjectFrames(connection);
      }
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
      ? this.#counts.keys()
      : [value.sessionID];
    for (const sessionID of demanded) {
      if (!admission.owns(sessionID)) continue;
      this.#fanout({
        t: "transcript.invalidated",
        instanceID: admission.instanceID,
        sessionID,
        version: value.version,
      }, (c) => c.welcomed && c.sessions.has(sessionID));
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
    this.broadcast(this.#harnessFrame(instance));
  }
  #describe(instance: InstanceRuntime): HarnessInstance {
    const { descriptor, harness } = instance;
    const containerTerminal = harness.capabilities.containerTerminal?.status();
    return {
      id: descriptor.id,
      label: instanceLabel(descriptor),
      kind: descriptor.kind,
      version: harness.core.version,
      status: !instance.container || instance.container.status === "running"
        ? instance.connectionState
        : instance.container.status === "starting"
        ? "connecting"
        : "reconnecting",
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
  content(sessionID: string, event: ContentOp, clock?: ContentClock): void {
    // Attention routed to an ancestor depends on the child's metadata. Publish
    // that authority before the event, including newly acquired scoped entries.
    if (isAttentionOp(event)) this.index.flush();
    const recipients = isAttentionOp(event)
      ? [sessionID, ...this.index.ancestors(sessionID)]
      : [sessionID];
    const delivered = this.#fanout({
      t: "content",
      sessionID,
      event: this.helperStartLabels?.event(
        () => this.#labelScope(sessionID),
        event,
      ) ?? event,
      ...(clock ? { clock } : {}),
    }, (c) => c.welcomed && recipients.some((id) => c.sessions.has(id)));
    this.contentDelivery.record({
      sessionID,
      operation: event.op,
      clock,
      state: "sent",
      recipients: delivered,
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
    else c.sessions.delete(id);
    if (enabled && this.#handovers.has(id)) {
      clearTimeout(this.#handovers.get(id));
      this.#handovers.delete(id);
      return; // transfer the existing native subscription without retiring its epoch
    }
    const count = (this.#counts.get(id) ?? 0) + (enabled ? 1 : -1);
    if (
      count === 0 && options?.detached && !this.#closed && c.transcriptResume &&
      this.#bound.get(id)?.resumeTranscript
    ) {
      const expiry = setTimeout(() => {
        this.#handovers.delete(id);
        this.#counts.delete(id);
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
      this.#updateSubscription(id, count, options?.resumed);
    } catch (cause) {
      this.#subscriptionFailure(cause);
      throw cause;
    }
  }
  #updateSubscription(id: string, count: number, resumed?: boolean): void {
    const owner = this.#bound.get(id) ??
      (count ? this.rpc.context.sessionReads.subscribedOwner(id) : undefined);
    if (!owner) return;
    if (count) this.#bound.set(id, owner);
    else this.#bound.delete(id);
    owner.subscriptions(id, count, resumed);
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
    const recoverInbox = () => {
      // Scoped peers have no Inbox baseline to cover the dropped suffix.
      if (c.hydration === 1) retire("Inbox delivery overflow");
      else void snapshots(true);
    };
    const inbox = new InboxDelivery({
      wake: () => c.outbox.bulkAvailable(),
      rebaseline: recoverInbox,
      watchCredit: () => {
        const timer = setTimeout(
          () => retire("Inbox credit unavailable"),
          policy.silencems,
        );
        return () => clearTimeout(timer);
      },
    });
    const c: Connection = {
      open,
      inbox,
      disconnect: (code, reason) => ws.close(code, reason),
      outbox: new ConnectionOutbox({
        open,
        bufferedAmount: () => ws.bufferedAmount,
        bufferedBulkLimit: INBOX_PACKET_BYTES,
        send: (packet) => ws.send(packet),
        nextBulk: () => inbox.pull(),
        defer: (run, blocked) => {
          const timer = setTimeout(run, blocked ? 10 : 0);
          return () => clearTimeout(timer);
        },
      }),
      welcomed: false,
      principal: "",
      sessions: new Set(),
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
      (view) =>
        this.sources.flatMap((source, i) =>
          (source.openHydration && c.hydration === 1 ? c.sources[i] : source)
            ?.keys?.(view) ?? []
        ),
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
    const scopedSources = new Set<FrameSource>();
    const bindSource = (n: number, source: FrameSource) => {
      c.sources[n] = source;
      releases.add(source.listen((frame) => {
        if (!c.welcomed) return;
        c.index.refresh();
        this.#send(c, { ...frame, epoch: c.view.epoch });
      }));
      if (source.close) releases.add(() => source.close!());
    };
    const leaseView = () => c.view;
    const entries = () => c.index.ids();
    for (const [n, source] of this.sources.entries()) {
      c.sources[n] = source;
      if (source.openHydration || !source.open) continue;
      bindSource(n, source.open(leaseView, socketID, entries));
    }
    let viewPreparation: AbortController | undefined;
    const snapshots = async (onlyInbox = false, { hello = false } = {}) => {
      const epoch = c.view.epoch;
      const preparation = !onlyInbox && scopedSources.size
        ? new AbortController()
        : undefined;
      if (!onlyInbox) viewPreparation = preparation;
      const current = () =>
        !controller.signal.aborted && !preparation?.signal.aborted &&
        c.view.epoch === epoch;
      let stagedLegacy = false, legacySent = false, othersInstalled = false;
      const ready = () => {
        if (
          current() && !onlyInbox && othersInstalled &&
          (!stagedLegacy || legacySent)
        ) this.#send(c, { t: "view.ready", epoch });
      };
      const offer = (wire: InboxWire) => {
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
        if (hello) {
          for (const source of scopedSources) {
            if (!source.initialFrame) continue;
            const frame = source.initialFrame();
            if (!current()) return;
            this.#send(c, { ...frame, epoch });
          }
        }
        for (const source of c.sources) {
          if (source.inboxSnapshot) {
            await source.inboxSnapshot(controller.signal, (wire) => {
              if (current()) offer(wire);
            });
            if (!current()) return;
            continue;
          }
          if (!source.snapshot || onlyInbox) continue;
          const frame = await source.snapshot(controller.signal);
          if (!current()) return;
          if (frame.t === "inbox.snapshot") {
            offer([JSON.stringify({ ...frame, epoch })]);
          } else this.#send(c, { ...frame, epoch });
        }
        if (preparation) {
          for (const source of scopedSources) {
            if (!current()) return;
            if (source.prepareView) {
              await source.prepareView(preparation.signal);
            }
          }
          if (!current()) return;
          this.index.flush();
        }
        othersInstalled = true;
        ready();
      } catch (cause) {
        if (!current()) return;
        publicFailure(
          cause,
          (id, error) => this.requests.diagnostic?.("view.snapshot", id, error),
        );
        // The baseline is incomplete. Retire its leases and let the client
        // reconnect through its ordinary recovery path, never acknowledge it.
        retire("View snapshot unavailable");
      }
    };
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
      get hydration() {
        return c.hydration;
      },
      view: leaseView,
      entries,
      indexRevision: () => c.index.revision,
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
      send: (event, context) => this.#sendRequestEvent(c, event, context),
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
      viewPreparation?.abort();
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
        const raw = object(JSON.parse(event.data)),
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
          welcoming = true;
          socketHeartbeat = controlHeartbeat && frame.socketHeartbeat === true;
          if (socketHeartbeat) clearTimeout(silenceDeadline);
          if (frame.transcriptResume === true) c.transcriptResume = true;
          inbox.credited = frame.inboxFlow === true;
          principal = c.principal = this.requests.identity();
          const identity = await requestFingerprint(`principal:${principal}`);
          if (!this.#connections.has(c)) return;
          const reads = this.rpc.context.sessionReads;
          const scopedHydration = frame.hydration === 1 &&
            reads.supportsMetadataCoverage();
          for (const [n, source] of this.sources.entries()) {
            if (!source.openHydration) continue;
            if (scopedHydration) {
              const scoped = source.openHydration(leaseView);
              bindSource(n, scoped);
              scopedSources.add(scoped);
              c.hydration = 1;
            } else if (source.open) {
              bindSource(n, source.open(leaseView, socketID, entries));
            }
          }
          this.requests.requested?.();
          selectionGeneration++;
          changed();
          this.index.flush();
          c.welcomed = true;
          clearTimeout(helloDeadline);
          const registry = reads.instances;
          this.#send(c, {
            t: "welcome",
            protocol: PROTOCOL_VERSION,
            viewAcknowledgements: true,
            transcriptReadOutcomes: true,
            ...(c.hydration ? { hydration: c.hydration } : {}),
            ...(inbox.credited ? { inboxFlow: true } : {}),
            ...(c.transcriptResume ? { transcriptResume: true } : {}),
            messages: this.messages,
            hydrationSettings: this.requests.hydrationSettings,
            ...(registry
              ? {
                roster: {
                  default: registry.default.descriptor.id,
                  instances: [
                    ...[...registry.values()].map((instance) =>
                      this.#describe(instance)
                    ),
                    ...registry.unavailable.values(),
                  ],
                },
              }
              : {}),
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
              ...this.requests.server,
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
          await snapshots(false, { hello: true });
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
          ) settle();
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
          // The keyed owner may replay startup misses after prepareView settles.
          viewPreparation?.abort();
          this.index.flush();
          if (next.selected !== c.view.selected) {
            selectionGeneration++;
            this.requests.coordinator.cancelTranscriptResume(recipient);
          }
          c.view = {
            ...next,
            pageSettled: next.selected === c.view.selected &&
              c.view.pageSettled,
          };
          this.requests.coordinator.transcriptFactsChanged(recipient);
          changed();
          c.index.refresh();
          await snapshots();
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
            resumed = delta !== undefined;
            if (resumed) {
              this.requests.coordinator.cancelTranscriptResume(recipient, id);
            } else if (from && id === c.view.selected && !c.view.pageSettled) {
              this.requests.coordinator.expectTranscriptResume(
                principal,
                recipient,
                id,
              );
            }
            // Use one synchronous cut: no newer publication can overtake this
            // acknowledgement on the newly attached socket.
            this.#send(c, {
              t: "transcript.resume",
              sessionID: id,
              delta: delta && this.helperStartLabels
                ? {
                  ...delta,
                  events: this.helperStartLabels.events(
                    this.#labelScope(id),
                    delta.events,
                  ),
                }
                : delta,
            });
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
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const errors: unknown[] = [],
      attempt = (release: () => void) => {
        try {
          release();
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
    if (errors.length) {
      throw new AggregateError(errors, "Connection cleanup failed");
    }
  }
}
