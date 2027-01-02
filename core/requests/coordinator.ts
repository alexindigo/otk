// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  canonicalRequest,
  createRequestMetadata,
  FETCH_SLOTS,
  fetchTier,
  isCancellation,
  MAX_CLIENT_FRAME_BYTES,
  OperationFailure,
  requestFingerprint,
  requestRef,
} from "@otk/protocol";
import type {
  DiagnosticSink,
  PublicFailure,
  ReceiptData,
  RequestControl,
  RequestEvent,
  RequestPolicy,
  RequestProgress,
  RequestRef,
  RequestWindow,
  ServerFrame,
  ViewLease,
} from "@otk/protocol";
import type { ReceiptKey, RequestRecord, Requests } from "@otk/store";
import type { RequestLifetime, RpcRegistry } from "../ws/registry.ts";
import type {
  PreparedRequest,
  RequestExecution,
  RpcExecutionPolicy,
} from "./types.ts";
import { ExecutionFailure, publicFailure } from "./failures.ts";
import {
  admissionClass,
  isTranscriptRead,
  type RequestLane,
  requestLane,
} from "./admission.ts";
import {
  NativeReadinessPending,
  RoutedHarnessFailure,
} from "./harness-failure.ts";
import { storageProblem } from "@otk/store";
import {
  type ReadDelivery,
  type ReadScheduleEvent,
  TranscriptAdmission,
} from "./transcript-admission.ts";
import {
  TranscriptReceiptQueue,
  type TranscriptReceiptTicket,
} from "./transcript-receipt-queue.ts";
import {
  claimPendingReply,
  shouldReconcileUnknownEffect,
} from "./pending-reply-fence.ts";
import {
  abandonedInputFailure,
  type AbandonedInputReason,
  canSupersedeRestartedInputWait,
  isAbandonedWindowExpired,
  isUndispatchedInputWait,
} from "./abandoned-input.ts";
import {
  contractCheckpointKind,
  decodeContractCheckpoint,
} from "../reports/checkpoint.ts";
export { MigratingSessions } from "./migrating.ts";

export type RequestRepository = Pick<
  Requests,
  | "get"
  | "admit"
  | "transition"
  | "inFlight"
  | "sweep"
  | "window"
  | "windowInfo"
  | "activeCount"
>;
export interface RequestRecipient {
  send(event: RequestEvent): void;
  lease: RequestLifetime;
}
interface Attachment {
  ref: RequestRef;
  view?: ViewLease;
  replayed: boolean;
  releaseAdmission?: () => void;
}
interface Entry {
  record: RequestRecord;
  ref: RequestRef;
  policy: RpcExecutionPolicy<never, unknown>;
  lane: RequestLane;
  prepared?: PreparedRequest;
  controller: AbortController;
  recipients: Map<RequestRecipient, Attachment>;
  result?: {
    outcome: Extract<
      Extract<RequestEvent, { t: "request.result" }>["outcome"],
      { ok: true }
    >;
    bytes: number;
  };
  work?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  turn?: { ready: Promise<void>; release(): void };
  target?: string;
  waiting: number;
  view?: ViewLease;
  owner?: RequestRecipient;
  lastConnection?: string;
  ownerAbort?: AbortController;
  readAdmitted?: boolean;
  parked?: { harnessIDs: readonly string[]; after: number; native: boolean };
  queue?: string;
  restarted?: true;
}
export interface CoordinatorOptions {
  registry: RpcRegistry;
  receipts: RequestRepository;
  policy: RequestPolicy;
  clock?: () => number;
  diagnostic?: (id: string, cause: unknown, operation?: string) => void;
  log?: DiagnosticSink;
  bootstrap?: boolean;
  fingerprint?: (canonical: string) => Promise<string>;
}
const identity = (key: ReceiptKey) =>
  JSON.stringify([key.principal, key.client_id, key.intent_key]);
const keyOf = (principal: string, ref: RequestRef): ReceiptKey => ({
  principal,
  client_id: ref.clientID,
  intent_key: ref.key,
});
const connectionKey = (principal: string, recipient: RequestRecipient) =>
  JSON.stringify([principal, recipient.lease.id]);
const terminal = (record: RequestRecord) =>
  ["succeeded", "failed", "released"].includes(record.state);
const reloadable = (policy: Entry["policy"]) =>
  policy.kind === "read" || policy.kind === "lease";
export function parkedResumeEdge(
  kind: Entry["policy"]["kind"],
  readable: number,
  ready: number,
): number {
  return kind === "read" || kind === "prepared-local"
    ? Math.max(readable, ready)
    : ready;
}
const scheduledRead = (
  policy: Entry["policy"],
  lane: RequestLane,
  method: string,
) => reloadable(policy) && (lane === "background" || isTranscriptRead(method));
const waitingAdmission = (entry: Entry) =>
  !!entry.prepared &&
  scheduledRead(entry.policy, entry.lane, entry.record.method) &&
  !entry.readAdmitted;
type LoadChunk = Extract<ServerFrame, { t: "load.chunk" }>;
type ReadLane = "current" | "attention" | "background" | "legacy";

/** S22: what a received OTK operation means for its target's state. */
export type OperationAttention = "working" | "blocked";
export interface OperationTarget {
  kind: "session" | "directory";
  id: string;
}
export interface AdmittedRequestInfo {
  method: string;
  sessionID?: string;
  resource?: string;
  intentKey: string;
}
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value) ?? "null").byteLength;

/** This continuation lost authority; a fresh attempt may only use the new row. */
class ReceiptRace extends Error {}
type ReceiptPatch =
  | Partial<RequestRecord>
  | ((record: RequestRecord) => Partial<RequestRecord> | undefined);

/** One admission/execution owner, independent of socket and presentation lifetimes. */
export class RequestCoordinator {
  #entries = new Map<string, Entry>();
  #leases = new Map<
    string,
    Map<
      RequestRecipient,
      { lifetime: RequestLifetime; ref: RequestRef; close(): void }
    >
  >();
  #queues = new Map<string, Promise<void>>();
  #parked = new Map<string, Set<Entry>>();
  #ready = new Map<string, { generation: string; edge: number }>();
  #readable = new Map<string, { generation: string; edge: number }>();
  #edge = 0;
  // Non-body lanes retain sender FIFO. The exact-intent fence also lives here,
  // independently of the socket body queue and of execution.
  #admissions = new Map<string, Promise<void>>();
  #transcriptReceipts = new WeakMap<RequestRecipient, TranscriptReceiptQueue>();
  #transcriptResumes = new WeakMap<
    RequestRecipient,
    { sessionID: string; release(): void }
  >();
  // Semantic effect ordering is distinct from the yielded executing turn.
  #nativeEffects = new Map<string, Promise<void>>();
  #sessionEffectListeners = new Set<
    (principal: string, sessionID: string) => void
  >();
  #targets = new Map<string, Set<Entry>>();
  #run = crypto.randomUUID();
  #started = false;
  #stopped = false;
  #jobs = new Set<Promise<void>>();
  #resultBytes = 0;
  #maintenance?: MapIterator<Entry>;
  #storagePending = new Set<Entry>();
  /** Received user operations by [principal, kind, target], then by receipt. */
  #operations = new Map<string, Map<string, OperationAttention>>();
  #operationListeners = new Set<
    (principal: string, target: OperationTarget) => void
  >();
  #admittedListeners = new Set<(info: AdmittedRequestInfo) => void>();
  #metadata = createRequestMetadata();
  #shutdown = new AbortController();
  #transcripts = new TranscriptAdmission<ReadLane>({
    classify: (demand) => {
      if (!("sessionID" in demand)) return "background";
      const view = demand.view?.();
      const { registry } = this.options;
      const session = registry.fetchIdentity(demand.sessionID);
      const current = view?.selected === demand.sessionID;
      // Scheduling priority does not establish native ownership.
      if (!session) return current ? "current" : "legacy";
      return fetchTier({
        kind: "content",
        session,
        attention: !current &&
          registry.attentionKinds(demand.sessionID).length > 0,
      }, {
        currentSession: current ? session : undefined,
      })?.reservation ?? "legacy";
    },
    current: "current",
    slots: [
      { lane: "current", capacity: FETCH_SLOTS.current },
      { lane: "attention", capacity: FETCH_SLOTS.attention, reserved: true },
      { lane: "background", capacity: FETCH_SLOTS.background },
      // Explicit older-peer body reads cannot borrow a hydration reservation.
      { lane: "legacy", capacity: 1 },
    ],
  });
  constructor(readonly options: CoordinatorOptions) {}
  transcriptFactsChanged(recipient?: RequestRecipient): void {
    if (recipient) this.#transcriptReceipts.get(recipient)?.pump();
    this.#transcripts.factsChanged();
  }
  #transcriptReceiptQueue(
    principal: string,
    recipient: RequestRecipient,
  ): TranscriptReceiptQueue {
    let queue = this.#transcriptReceipts.get(recipient);
    if (!queue) {
      queue = new TranscriptReceiptQueue({
        selected: () => recipient.lease.view?.()?.selected,
        signal: AbortSignal.any([
          recipient.lease.signal,
          this.#shutdown.signal,
        ]),
        holdBackground: (active) =>
          this.#holdBackground(principal, recipient, active),
        wake: () => this.#transcripts.factsChanged(),
      });
      this.#transcriptReceipts.set(recipient, queue);
    }
    return queue;
  }
  /** The socket told its selected reader to reacquire a missing baseline. */
  expectTranscriptResume(
    principal: string,
    recipient: RequestRecipient,
    sessionID: string,
  ): void {
    if (this.#transcriptResumes.get(recipient)?.sessionID === sessionID) return;
    this.cancelTranscriptResume(recipient);
    this.#transcriptResumes.set(recipient, {
      sessionID,
      release: this.#holdBackground(principal, recipient),
    });
  }
  cancelTranscriptResume(
    recipient: RequestRecipient,
    sessionID?: string,
  ): void {
    const pending = this.#transcriptResumes.get(recipient);
    if (
      !pending || sessionID !== undefined && pending.sessionID !== sessionID
    ) {
      return;
    }
    this.#transcriptResumes.delete(recipient);
    pending.release();
  }
  #holdBackground(
    principal: string,
    recipient: RequestRecipient,
    active?: () => boolean,
  ): () => void {
    return this.#transcripts.holdBackground(
      connectionKey(principal, recipient),
      AbortSignal.any([recipient.lease.signal, this.#shutdown.signal]),
      active,
    );
  }
  #holdSelectedBody(
    principal: string,
    recipient: RequestRecipient,
    sessionID: string,
    method: string,
  ): () => void {
    const release = this.#holdBackground(
      principal,
      recipient,
      () => recipient.lease.view?.()?.selected === sessionID,
    );
    if (method === "session.messages") {
      // Hand over before dropping any other hold. An archive cannot refill
      // the live baseline and does not consume a resume miss.
      this.cancelTranscriptResume(recipient, sessionID);
    }
    return release;
  }
  /** Readiness is an edge from a particular harness, not a socket event. */
  wake(harnessID: string, generation: string): void {
    this.wakeReadable(harnessID, generation);
    this.#wake(this.#ready, harnessID, generation);
  }
  /** Reads can rejoin admission before effects are allowed to dispatch. */
  wakeReadable(harnessID: string, generation: string): void {
    this.#wake(this.#readable, harnessID, generation);
  }
  #wake(
    edges: Map<string, { generation: string; edge: number }>,
    harnessID: string,
    generation: string,
  ): void {
    if (
      this.#stopped || edges.get(harnessID)?.generation === generation
    ) {
      return;
    }
    edges.set(harnessID, { generation, edge: ++this.#edge });
    for (const entry of this.#parked.get(harnessID) ?? []) {
      this.#resumeParked(entry);
    }
  }
  #park(
    entry: Entry,
    harnessID: string | readonly string[],
    after: number,
    native = false,
  ): void | Promise<void> {
    const harnessIDs = typeof harnessID === "string" ? [harnessID] : harnessID;
    for (const id of harnessIDs) {
      const entries = this.#parked.get(id) ?? new Set<Entry>();
      this.#parked.set(id, entries);
      entries.add(entry);
    }
    entry.parked = { harnessIDs, after, native };
    return this.#progress(entry, {
      phase: "waiting",
      code: "backend-unavailable",
    });
  }
  #waitUnavailable(
    entry: Entry,
    cause: OperationFailure,
    started: number,
  ): void | Promise<void> {
    if (cause instanceof RoutedHarnessFailure) {
      return this.#park(
        entry,
        cause instanceof NativeReadinessPending
          ? cause.harnessIDs
          : cause.harnessID,
        started,
      );
    } else {
      // Without a harness readiness edge to wait for, leave the read resumable.
      return this.#progress(entry, { phase: "waiting", code: "working" });
    }
  }
  #unpark(entry: Entry): void {
    if (!entry.parked) return;
    for (const id of entry.parked.harnessIDs) {
      const entries = this.#parked.get(id)!;
      entries.delete(entry);
      if (!entries.size) this.#parked.delete(id);
    }
    entry.parked = undefined;
  }
  #parkedEdge(entry: Entry, harnessIDs: readonly string[]): number {
    return Math.max(...harnessIDs.map((id) =>
      parkedResumeEdge(
        entry.policy.kind,
        this.#readable.get(id)?.edge ?? 0,
        this.#ready.get(id)?.edge ?? 0,
      )
    ));
  }
  #resumeParked(entry: Entry): void {
    if (terminal(entry.record)) return;
    const parked = entry.parked;
    if (!parked) return;
    if (parked.native || entry.record.dispatched_at === null) {
      const failures = parked.harnessIDs.map((id) =>
        this.options.registry.nativeUnavailable(id)
      );
      if (failures.every((failure) => failure !== undefined)) {
        this.#settleParked(entry, failures[0]);
        return;
      }
      if (
        parked.harnessIDs.length > 1 &&
        failures.some((failure) => failure !== undefined)
      ) {
        // One owner failing cannot decide a list that another owner can serve.
        // Rerun to use readable sources or wait on the remaining attaching set.
        this.#resume(entry, true);
        return;
      }
    }
    const edge = this.#parkedEdge(entry, parked.harnessIDs);
    if (edge > parked.after) this.#resume(entry, true);
  }
  #settleParked(entry: Entry, failure: unknown): void {
    if (this.#storagePending.has(entry)) return;
    try {
      this.#fail(entry, failure);
      this.#releaseTarget(entry);
      entry.prepared = undefined;
      this.#retire(entry);
    } catch (error) {
      this.#writeProblem(entry, error);
    }
  }
  /** Publish a definite no-dispatch result before the failed owner is retired. */
  settleNativeUnavailable(harnessID: string): void {
    for (const entry of [...(this.#parked.get(harnessID) ?? [])]) {
      this.#resumeParked(entry);
    }
  }
  #resume(entry: Entry, afterWake = false): void {
    this.#schedule(
      entry,
      entry.record.dispatched_at !== null || terminal(entry.record) ||
        !!(entry.restarted && entry.policy.custody &&
          entry.policy.recoverOnStart?.(entry.record)),
      afterWake,
    );
  }
  /** Operations this server received for a target (a session, or a project
   * directory for operations without one): input or authentication waits
   * block it, queued, running and reconciling work count as work. */
  operation(
    principal: string,
    target: OperationTarget,
  ): OperationAttention | undefined {
    const values = this.#operations.get(
      JSON.stringify([principal, target.kind, target.id]),
    );
    if (!values?.size) return undefined;
    return [...values.values()].some((value) => value === "blocked")
      ? "blocked"
      : "working";
  }
  /** Targets with a received operation, for an observer's initial pass. */
  operationTargets(principal: string): OperationTarget[] {
    return [...this.#operations.keys()].flatMap((key) => {
      const [owner, kind, id] = parseJson(key) as [
        string,
        OperationTarget["kind"],
        string,
      ];
      return owner === principal ? [{ kind, id }] : [];
    });
  }
  listenOperations(
    listener: (principal: string, target: OperationTarget) => void,
  ): () => void {
    this.#operationListeners.add(listener);
    return () => this.#operationListeners.delete(listener);
  }
  /** One record observer for every receipt change; bookkeeping, reads,
   * settled and failed operations never colour a target. */
  #observe(entry: Entry): void {
    const record = entry.record;
    const target: OperationTarget | undefined = record.scope_session
      ? { kind: "session", id: record.scope_session }
      : record.scope_directory
      ? { kind: "directory", id: record.scope_directory }
      : undefined;
    if (!target) return;
    const metadata = this.#metadata.get(record.method);
    const value: OperationAttention | undefined =
      metadata?.kind === "mutation" &&
        metadata.presentation !== "bookkeeping" &&
        metadata.suppressLamp !== true &&
        !terminal(record) && record.error_code === null &&
        this.#entries.get(identity(record)) === entry
        ? record.state === "waiting" &&
            record.progress_code === "input-required"
          ? "blocked"
          : "working"
        : undefined;
    const key = JSON.stringify([record.principal, target.kind, target.id]);
    const before = this.operation(record.principal, target);
    const values = this.#operations.get(key) ?? new Map();
    if (value) values.set(identity(record), value);
    else values.delete(identity(record));
    if (values.size) this.#operations.set(key, values);
    else this.#operations.delete(key);
    if (before === this.operation(record.principal, target)) return;
    for (const listener of this.#operationListeners) {
      listener(record.principal, target);
    }
  }
  #now(): number {
    return (this.options.clock ?? Date.now)();
  }
  #logSchedule(
    event: "arrival" | ReadScheduleEvent,
    requestKey: string,
    sessionID: string | null,
    lane: RequestLane,
    classification: ReadLane | null,
    previousClassification?: ReadLane,
  ): void {
    const { log } = this.options;
    if (!log) return;
    try {
      const record = {
        event,
        requestKey,
        sessionID,
        lane,
        classification,
        ...(event === "re-ranked" && { previousClassification }),
        monotonicMs: performance.now(),
      };
      log("info", `request.schedule ${JSON.stringify(record)}`);
    } catch {
      // Diagnostics cannot affect admission or receipt delivery.
    }
  }
  #failure(
    cause: unknown,
    method?: string,
    scope?: { sessionID?: string; directory?: string },
    origin?: import("@otk/protocol").RequestOrigin,
  ): PublicFailure {
    return publicFailure(
      cause,
      (id, error) => this.options.diagnostic?.(id, error, method),
      {
        ...(method ? { action: method } : {}),
        ...(origin ? { origin } : {}),
        ...(scope ? { target: scope } : {}),
      },
    );
  }
  window(): RequestWindow {
    const value = this.options.receipts.window(
      this.#now(),
      this.options.policy.windowms,
    );
    return { id: value.id, expiresAt: value.expires_at };
  }
  #hasLiveWindow = (id: string): boolean =>
    (this.options.receipts.windowInfo(id)?.expires_at ?? 0) > this.#now();

  async start(): Promise<void> {
    if (this.#started || this.#stopped) return;
    let after: ReceiptKey | undefined;
    for (;;) {
      const rows = this.options.receipts.inFlight(
        after,
        this.options.policy.resumebatch,
      );
      for (const record of rows) {
        if (this.#stopped) return;
        const policy = this.options.registry.policy(record.method);
        if (!policy) throw new Error("Missing recovery registration");
        const ref = {
          clientID: record.client_id,
          key: record.intent_key,
          window: record.window_id,
          id: crypto.randomUUID(),
        };
        const entry = this.#entry(record, ref, policy);
        entry.restarted = true;
        if (record.execution === "lease") {
          await this.#transition(entry, { state: "released" });
        } else if (
          record.dispatched_at !== null || policy.recoverOnStart?.(record)
        ) this.#schedule(entry, true);
        else if (this.#windowExpired(entry.record)) {
          this.#settleAbandonedInput(entry, "expired");
        } else {
          await this.#transition(entry, {
            owner_run: null,
            state: "waiting",
            progress_code: "input-required",
          });
        }
      }
      if (rows.length < this.options.policy.resumebatch) break;
      after = rows.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    this.#started = true;
  }
  #entry(
    record: RequestRecord,
    ref: RequestRef,
    policy: Entry["policy"],
    lane = requestLane(policy, { method: record.method }),
  ): Entry {
    const id = identity(record);
    let entry = this.#entries.get(id);
    if (!entry) {
      entry = {
        record,
        ref: {
          ...ref,
          origin: (record.origin ?? undefined) as
            | import("@otk/protocol").RequestOrigin
            | undefined,
        },
        policy,
        lane,
        controller: new AbortController(),
        recipients: new Map(),
        waiting: 0,
      };
      this.#entries.set(id, entry);
      // Admission (including startup replay) is in durable receipt order.
      // Keep this claim while an earlier write's window is live and no newer
      // post-restart intent has superseded it; abandoned undispatched waits
      // settle with a no-effect proof and release the claim.
      if (
        !terminal(record) && policy.priority !== "interrupt" &&
        policy.ordering === "target" &&
        (policy.kind === "local" || policy.kind === "prepared-local")
      ) {
        const target = record.scope_resource
          ? ["resource", record.scope_resource]
          : record.scope_session
          ? ["session", record.scope_session, record.method]
          : record.scope_directory
          ? ["directory", record.scope_directory, record.method]
          : undefined;
        if (target) {
          entry.target = JSON.stringify([record.principal, target]);
          const queue = this.#targets.get(entry.target) ?? new Set();
          queue.add(entry);
          this.#targets.set(entry.target, queue);
        }
      }
    }
    this.#observe(entry);
    return entry;
  }
  #transition(
    entry: Entry,
    patch: ReceiptPatch,
    committed?: () => void,
  ): void {
    const values = typeof patch === "function" ? patch(entry.record) : patch;
    if (!values) return;
    entry.record = this.options.receipts.transition(
      entry.record,
      entry.record.seq,
      { ...values, updated_at: this.#now() },
    );
    this.#observe(entry);
    committed?.();
  }
  #writeProblem(entry: Entry, error: unknown): void {
    if (error instanceof ReceiptRace) return;
    if (storageProblem(error)) this.#storagePending.add(entry);
    this.#executionFailure(entry, error);
  }
  /** Metadata-only writes advance the durable sequence too. Advance the
   * recipient cursor without requiring a replay of the original request. */
  #checkpoint(entry: Entry, patch: ReceiptPatch): void {
    this.#transition(entry, patch, () => {
      for (const [recipient, { ref }] of entry.recipients) {
        this.#snapshot(entry, recipient, ref, true);
      }
    });
  }
  #refresh(
    entry: Entry,
    current = this.options.receipts.get(entry.record),
  ): boolean {
    if (!current || current.seq === entry.record.seq) return false;
    entry.record = current;
    this.#observe(entry);
    for (const [recipient, { ref }] of entry.recipients) {
      this.#snapshot(entry, recipient, ref, true);
    }
    return true;
  }
  #emit(entry: Entry, event: RequestEvent): void {
    for (const [recipient, attachment] of entry.recipients) {
      try {
        recipient.send({ ...event, ref: attachment.ref });
      } catch {
        this.#detachEntry(entry, recipient);
      } finally {
        if (event.t === "request.result") this.#releaseAdmission(attachment);
      }
    }
  }
  #progress(entry: Entry, progress: RequestProgress): void | Promise<void> {
    // Keep the exact prompt POST witness in resumable metadata when the
    // generic coordinator later yields or reacquires its working turn.
    if (terminal(entry.record)) {
      if (entry.record.state === "succeeded" && entry.policy.kind === "read") {
        this.#emit(entry, {
          t: "request.progress",
          ref: entry.ref,
          seq: entry.record.seq,
          progress,
        });
      }
      return;
    }
    return this.#transition(entry, (record) => {
      if (terminal(record)) return;
      if (
        progress.code === "working" &&
        record.progress_code === "prompt-attempted"
      ) {
        progress = { ...progress, code: "prompt-attempted" };
      }
      return {
        state: progress.phase,
        ...(progress.phase === "running" ? { owner_run: this.#run } : {}),
        progress_code: progress.code,
        progress_completed: progress.completed ?? null,
        progress_total: progress.total ?? null,
      };
    }, () => {
      if (waitingAdmission(entry)) return;
      this.#emit(entry, {
        t: "request.progress",
        ref: entry.ref,
        seq: entry.record.seq,
        progress,
      });
    });
  }
  #snapshot(
    entry: Entry,
    recipient: RequestRecipient,
    ref: RequestRef,
    replayed: boolean,
  ): void {
    const record = entry.record;
    const attachment = entry.recipients.get(recipient);
    try {
      recipient.send({
        t: "request.accepted",
        ref,
        seq: record.seq,
        acceptedAt: record.accepted_at,
        retentionUntil: record.retention_until,
        replayed,
      });
      if (
        record.state === "failed" ||
        record.state === "released" && record.error_code !== null
      ) {
        recipient.send({
          t: "request.result",
          ref,
          seq: record.seq,
          outcome: {
            ok: false,
            error: {
              code: record.error_code!,
              retry: record.error_retry!,
              diagnosticID: record.diagnostic_id!,
              diagnosticSource: "server",
              ...(record.error_field ? { field: record.error_field } : {}),
              facts: record.error_facts ? parseJson(record.error_facts) : {
                action: record.method,
                target: {
                  sessionID: record.scope_session ?? undefined,
                  directory: record.scope_directory ?? undefined,
                },
              },
            },
          },
        });
      } else if (entry.result) {
        recipient.send({
          t: "request.result",
          ref,
          seq: record.seq,
          outcome: entry.result.outcome,
        });
      } else if (!terminal(record)) {
        recipient.send({
          t: "request.progress",
          ref,
          seq: record.seq,
          progress: {
            phase: record.state as RequestProgress["phase"],
            code: (record.progress_code ?? "queued") as RequestProgress["code"],
          },
        });
      }
    } catch {
      this.#detachEntry(entry, recipient);
    } finally {
      this.#releaseAdmission(attachment);
    }
  }
  #releaseAdmission(attachment: Attachment | undefined): void {
    if (!attachment) return;
    const release = attachment.releaseAdmission;
    attachment.releaseAdmission = undefined;
    release?.();
  }
  #attach(entry: Entry, recipient: RequestRecipient, attachment: Attachment) {
    const previous = entry.recipients.get(recipient);
    if (previous?.releaseAdmission) {
      // A plain resume moves delivery to a new attempt, not to a new grant.
      if (attachment.releaseAdmission) previous.releaseAdmission();
      else attachment.releaseAdmission = previous.releaseAdmission;
      previous.releaseAdmission = undefined;
    }
    entry.recipients.set(recipient, attachment);
    if (!entry.work) {
      entry.lane = requestLane(entry.policy, {
        method: entry.record.method,
        sessionID: entry.record.scope_session,
        selected: attachment.view?.selected,
      });
      entry.view = attachment.view;
    }
    if (!waitingAdmission(entry) || terminal(entry.record)) {
      this.#snapshot(entry, recipient, attachment.ref, attachment.replayed);
    }
  }
  #detachEntry(entry: Entry, recipient: RequestRecipient): void {
    this.#releaseAdmission(entry.recipients.get(recipient));
    entry.recipients.delete(recipient);
    if (entry.owner === recipient && recipient.lease.signal.aborted) {
      entry.ownerAbort?.abort();
    }
  }
  #admitRead(entry: Entry): void {
    if (entry.readAdmitted) return;
    entry.readAdmitted = true;
    for (const [recipient, { ref, replayed }] of entry.recipients) {
      this.#snapshot(entry, recipient, ref, replayed);
    }
  }
  async #releaseRead(entry: Entry, recipient: RequestRecipient): Promise<void> {
    const attachment = entry.recipients.get(recipient);
    const unpublished = attachment && waitingAdmission(entry);
    this.#detachEntry(entry, recipient);
    if (entry.recipients.size || terminal(entry.record)) return;
    entry.controller.abort();
    await this.#transition(entry, {
      state: "released",
      ...(unpublished
        ? {
          error_code: "request.released",
          error_retry: "none",
          diagnostic_id: crypto.randomUUID(),
        }
        : {}),
    });
    if (unpublished) {
      // A queued read never had an admission frame. Settle its original
      // attempt from the terminal receipt, without opening the read lane.
      this.#snapshot(entry, recipient, attachment.ref, attachment.replayed);
    }
    entry.prepared = undefined;
    this.#retire(entry);
  }
  async accept(
    principal: string,
    control: RequestControl,
    recipient: RequestRecipient,
  ): Promise<void> {
    if (!this.#started || this.#stopped) {
      throw new Error("Request coordinator is not admitting");
    }
    if (recipient.lease.signal.aborted) return;
    // Acquisition belongs to the view at ingress, before fingerprinting or
    // queued execution can yield to a newer socket view.
    const view = structuredClone(recipient.lease.view?.());
    if (control.t !== "request") {
      const refs = control.t === "request.resume"
        ? control.items
        : control.refs;
      if (refs.length > this.options.policy.resumebatch) {
        throw new TypeError("Request control batch too large");
      }
      for (const item of refs) {
        const ref = requestRef(
          "ref" in item ? item.ref : item,
          this.options.bootstrap,
        );
        const key = keyOf(principal, ref);
        const record = this.options.receipts.get(key);
        const lease = control.t === "request.release"
          ? this.#leases.get(identity(keyOf(principal, ref)))?.get(recipient)
          : undefined;
        if (
          record && (record.origin ?? undefined) !== ref.origin ||
          lease && lease.ref.origin !== ref.origin
        ) {
          if (control.t === "request.resume") {
            recipient.send({
              t: "request.rejected",
              ref,
              error: this.#failure(
                new ExecutionFailure({
                  code: "request.conflict",
                  retry: "none",
                }),
              ),
            });
          }
          continue;
        }
        // A request-owned lease can outlive its terminal receipt. Its captured
        // admission identity still validates cleanup without reviving a receipt.
        if (
          lease && lease.ref.window === ref.window &&
          (!record || record.window_id === ref.window)
        ) lease.close();
        if (!record || record.window_id !== ref.window) {
          if (control.t !== "request.resume") continue;
          const live = !record && this.#hasLiveWindow(ref.window);
          recipient.send({
            t: "request.rejected",
            ref,
            error: this.#failure(
              new ExecutionFailure({
                code: live ? "request.input-required" : "request.expired",
                retry: live ? "same-intent" : "none",
              }),
            ),
          });
          continue;
        }
        const policy = this.options.registry.policy(record.method);
        if (!policy) throw new Error("Missing execution registration");
        const lane = requestLane(policy, {
          method: record.method,
          sessionID: record.scope_session,
          selected: view?.selected,
        });
        const entry = this.#entry(record, ref, policy, lane);
        if (control.t === "request.release") {
          if (reloadable(policy)) await this.#releaseRead(entry, recipient);
          else this.#detachEntry(entry, recipient);
        } else if (control.t === "request.received") {
          if ("seq" in item && item.seq >= record.seq) {
            this.#dropResult(entry);
            this.#detachEntry(entry, recipient);
            this.#retire(entry);
          }
        } else {
          if (
            this.#isAbandonedInputWait(entry) &&
            this.#windowExpired(entry.record)
          ) {
            this.#settleAbandonedInput(entry, "expired", { retire: false });
          }
          this.#attach(entry, recipient, { ref, view, replayed: true });
          if (!terminal(entry.record)) this.#notifyAdmitted(entry.record);
          if (
            !entry.work &&
            (!terminal(entry.record) ||
              entry.record.state === "succeeded" && !entry.result &&
                entry.recipients.has(recipient))
          ) {
            this.#resume(entry);
          }
        }
      }
      return;
    }
    const ref = requestRef(control.ref, this.options.bootstrap);
    const key = keyOf(principal, ref);
    let admission: { ready?: Promise<void>; release(): void } | undefined;
    let receiptTicket: TranscriptReceiptTicket | undefined;
    let releaseAdmission: (() => void) | undefined;
    let failureScope: { sessionID?: string; directory?: string } | undefined;
    try {
      const limit = this.options.policy.inputbytes;
      const selected = view?.selected;
      const target = { method: control.method, selected };
      const prepared = this.options.registry.prepare(
        control.method,
        control.params,
      );
      failureScope = prepared.scope;
      if (!prepared.execution) {
        throw new ExecutionFailure({ code: "request.policy", retry: "none" });
      }
      const lane = requestLane(prepared.execution, {
        ...target,
        sessionID: prepared.scope.sessionID,
      });
      if (
        !this.options.bootstrap &&
        scheduledRead(prepared.execution, lane, control.method)
      ) {
        this.#logSchedule(
          "arrival",
          ref.key,
          prepared.scope.sessionID ?? null,
          lane,
          null,
        );
      }
      const canonical = canonicalRequest(control.params);
      const size = new TextEncoder().encode(canonical).byteLength;
      if (
        size >= MAX_CLIENT_FRAME_BYTES ||
        lane === "background" && !isTranscriptRead(control.method) &&
          size > limit
      ) {
        throw new ExecutionFailure({
          code: "request.payload-too-large",
          retry: "new-intent",
          facts: { reason: "This request's input exceeds the size limit." },
        });
      }
      const transcript = isTranscriptRead(control.method);
      const targetSession = prepared.scope.sessionID;
      // Transcript bodies use the reserved read lanes, not the static method
      // list (history.messages can also be an explicit non-selected body).
      const selectedBody = transcript && targetSession === selected
        ? selected
        : undefined;
      if (!this.options.bootstrap) {
        if (selectedBody !== undefined) {
          releaseAdmission = this.#holdSelectedBody(
            principal,
            recipient,
            selectedBody,
            control.method,
          );
        } else if (!transcript && lane === "foreground") {
          // Independent reads must not wait while an action is admitting.
          releaseAdmission = this.#holdBackground(principal, recipient);
        }
      }
      const hash = this.options.fingerprint ?? requestFingerprint;
      let fingerprint: string;
      // Only socket recipients carry a live view lease; HTTP/bootstrap retain
      // their existing lane and acceptance turn.
      if (
        transcript && targetSession !== undefined && recipient.lease.view &&
        !this.options.bootstrap
      ) {
        receiptTicket = this.#transcriptReceiptQueue(principal, recipient)
          .register(targetSession);
        fingerprint = await hash(canonical);
        receiptTicket.fingerprintReady();
        // Let the existing stopped-coordinator check handle shutdown; a
        // disconnected socket can drop an ungranted receipt immediately.
        if (!await receiptTicket.turn && !this.#stopped) return;
      } else {
        admission = this.#admission(JSON.stringify([
          principal,
          reloadable(prepared.execution) ? recipient.lease.id : ref.clientID,
          lane,
        ]));
        [fingerprint] = await Promise.all([
          hash(canonical),
          admission.ready,
        ]);
      }
      if (reloadable(prepared.execution) && recipient.lease.signal.aborted) {
        return;
      }
      if (this.#stopped) {
        throw new Error("Request coordinator is not admitting");
      }
      const old = this.options.receipts.get(key);
      if (
        old &&
        (old.fingerprint !== fingerprint || old.method !== control.method ||
          old.window_id !== ref.window ||
          (old.origin ?? undefined) !== ref.origin)
      ) throw new ExecutionFailure({ code: "request.conflict", retry: "none" });
      const now = this.#now(),
        window = this.options.receipts.windowInfo(ref.window);
      if (!old && (!window || window.expires_at <= now)) {
        throw new ExecutionFailure({ code: "request.expired", retry: "none" });
      }
      const scope = prepared.scope;
      // Old intents resume by key, never by decoding a previously issued handle.
      const custody = old ? undefined : prepared.custody?.();
      const record: RequestRecord = {
        ...key,
        window_id: ref.window,
        method: control.method,
        fingerprint,
        origin: ref.origin ?? null,
        execution: prepared.execution.kind === "prepared-local"
          ? "local"
          : prepared.execution.kind,
        state: "queued",
        seq: 1,
        accepted_at: now,
        updated_at: now,
        retention_until: old?.retention_until ??
          Math.max(now, window!.expires_at) + this.options.policy.retentionms,
        dispatched_at: null,
        owner_run: null,
        scope_session: custody?.sessionID ?? scope.sessionID ?? null,
        ...(custody && { scope_instance: custody.instanceID }),
        scope_directory: scope.directory ?? null,
        scope_resource: scope.resource ?? null,
        progress_code: "queued",
        progress_completed: null,
        progress_total: null,
        ...(custody ? this.#receipt(custody.receipt) : {
          receipt_kind: null,
          receipt_json: null,
        }),
        error_code: null,
        error_retry: null,
        error_field: null,
        diagnostic_id: null,
        error_facts: null,
      };
      const admitted = this.options.receipts.admit(record);
      if (this.#stopped) return;
      const entry = this.#entry(admitted.record, ref, prepared.execution, lane);
      const expiredReplay = !admitted.inserted &&
        isUndispatchedInputWait(entry, false) &&
        this.#windowExpired(entry.record, now);
      if (expiredReplay) {
        this.#settleAbandonedInput(entry, "expired", { retire: false });
      }
      if (!terminal(entry.record)) this.#notifyAdmitted(entry.record);
      if (!expiredReplay && entry.record.state !== "failed") {
        if (entry.policy.kind === "native" && !terminal(entry.record)) {
          if (entry.record.dispatched_at === null) entry.prepared ??= prepared;
        } else if (
          entry.record.dispatched_at === null || entry.policy.kind === "read" ||
          terminal(entry.record)
        ) entry.prepared = prepared;
      }
      if (!recipient.lease.signal.aborted) {
        if (
          receiptTicket && !releaseAdmission && targetSession !== undefined &&
          targetSession === recipient.lease.view?.()?.selected
        ) {
          // Keep the scheduler fenced until this late-selected receipt is
          // attached, without changing the view that owns its result.
          releaseAdmission = this.#holdSelectedBody(
            principal,
            recipient,
            targetSession,
            control.method,
          );
        }
        this.#attach(entry, recipient, {
          ref,
          view,
          replayed: !admitted.inserted,
          releaseAdmission,
        });
        releaseAdmission = undefined;
      } else {
        this.#retire(entry);
      }
      if (
        admitted.inserted && entry.target && entry.prepared &&
        !terminal(entry.record)
      ) {
        this.#supersedeAbandonedTargets(entry);
      }
      if (
        !expiredReplay && !entry.work &&
        (!terminal(entry.record) ||
          entry.record.state === "succeeded" && !entry.result &&
            entry.recipients.has(recipient))
      ) {
        this.#resume(entry);
      }
    } catch (cause) {
      recipient.send({
        t: "request.rejected",
        ref,
        error: this.#failure(cause, control.method, failureScope, ref.origin),
      });
    } finally {
      releaseAdmission?.();
      admission?.release();
      receiptTicket?.release();
    }
  }
  #admission(key: string) {
    // No predecessor means priority eligibility at ingress, before any await.
    const ready = this.#admissions.get(key);
    const released = Promise.withResolvers<void>();
    const tail = Promise.resolve(ready).then(() => released.promise);
    this.#admissions.set(key, tail);
    // Preflight or hashing can fail before the previous admission finishes. Don't
    // let that early release unlink the predecessor from future requests.
    void tail.then(() => {
      if (this.#admissions.get(key) === tail) this.#admissions.delete(key);
    });
    return { ready, release: () => released.resolve() };
  }
  async #acquire(entry: Pick<Entry, "turn">, queue?: string): Promise<void> {
    if (queue && !entry.turn) {
      const predecessor = this.#queues.get(queue);
      const released = Promise.withResolvers<void>();
      const ready = Promise.resolve(predecessor);
      const tail = ready.then(() => released.promise);
      this.#queues.set(queue, tail);
      entry.turn = {
        ready,
        release: () => {
          released.resolve();
          if (this.#queues.get(queue) === tail) this.#queues.delete(queue);
        },
      };
    }
    await entry.turn?.ready;
  }
  #yield(entry: Pick<Entry, "turn">): void {
    entry.turn?.release();
    entry.turn = undefined;
  }
  /** Another native effect holds this session's ordering permission now. */
  sessionEffectPending(principal: string, sessionID: string): boolean {
    return this.#nativeEffects.has(JSON.stringify([principal, sessionID]));
  }
  listenSessionEffectSettled(
    listener: (principal: string, sessionID: string) => void,
  ): () => void {
    this.#sessionEffectListeners.add(listener);
    return () => this.#sessionEffectListeners.delete(listener);
  }
  listenRequestAdmitted(
    listener: (info: AdmittedRequestInfo) => void,
  ): () => void {
    this.#admittedListeners.add(listener);
    return () => this.#admittedListeners.delete(listener);
  }
  #notifyAdmitted(record: RequestRecord): void {
    if (!this.#admittedListeners.size) return;
    const info: AdmittedRequestInfo = {
      method: record.method,
      sessionID: record.scope_session ?? undefined,
      resource: record.scope_resource ?? undefined,
      intentKey: record.intent_key,
    };
    for (const listener of this.#admittedListeners) listener(info);
  }
  #settleSessionEffect(
    key: string,
    work: Promise<void>,
    principal: string,
    sessionID: string,
  ): void {
    if (this.#nativeEffects.get(key) !== work) return;
    this.#nativeEffects.delete(key);
    for (const listener of this.#sessionEffectListeners) {
      listener(principal, sessionID);
    }
  }
  /** A durable feature can own its own receipt. It still takes the same
   * native ordering permission and yields the same executing turn on I/O. */
  sessionEffect<T>(
    principal: string,
    sessionID: string,
    signal: AbortSignal,
    run: (wait: <R>(ready: Promise<R>) => Promise<R>) => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([principal, sessionID]);
    const predecessor = this.#nativeEffects.get(key);
    const entry: Pick<Entry, "turn"> = {};
    const result = Promise.resolve(predecessor).then(async () => {
      signal.throwIfAborted();
      await this.#acquire(entry, key);
      try {
        signal.throwIfAborted();
        return await run(async <R>(ready: Promise<R>) => {
          this.#yield(entry);
          try {
            return await ready;
          } finally {
            if (!signal.aborted) await this.#acquire(entry, key);
          }
        });
      } finally {
        this.#yield(entry);
      }
    });
    const work = result.then(() => {}, () => {});
    this.#nativeEffects.set(key, work);
    this.#jobs.add(work);
    const finish = () => {
      this.#jobs.delete(work);
      this.#settleSessionEffect(key, work, principal, sessionID);
    };
    void work.then(finish);
    return result;
  }
  #execution(
    entry: Entry,
    queue?: string,
    recovering = false,
    onReplay?: () => void,
  ): RequestExecution {
    return {
      admission: admissionClass(entry.lane),
      principal: entry.record.principal,
      restarted: entry.restarted,
      admittedCustody: entry.policy.custody ? entry.record : undefined,
      hasLiveWindow: this.#hasLiveWindow,
      get instanceID() {
        return entry.record.scope_instance ?? undefined;
      },
      get resourceID() {
        return entry.record.scope_resource ?? undefined;
      },
      pinInstance: (instanceID) => {
        entry.controller.signal.throwIfAborted();
        this.#checkpoint(entry, (record) => {
          if (record.scope_instance === instanceID) return;
          if (
            entry.policy.kind !== "native" || record.scope_instance ||
            record.dispatched_at !== null || terminal(record)
          ) throw new Error("Cannot change a native receipt's instance");
          return { scope_instance: instanceID };
        });
      },
      key: {
        clientID: entry.ref.clientID,
        key: entry.ref.key,
        window: entry.ref.window,
        ...(entry.record.origin
          ? {
            origin: entry.record
              .origin as import("@otk/protocol").RequestOrigin,
          }
          : {}),
      },
      signal: entry.controller.signal,
      progress: (value) => this.#progress(entry, value),
      wait: async <T>(ready: Promise<T>): Promise<T> => {
        if (entry.waiting++ === 0) {
          this.#yield(entry);
          this.#progress(entry, {
            phase: "waiting",
            // Yielding I/O is not evidence that the backend is unavailable.
            // Keep action-specific pending copy until actual liveness evidence.
            code: "working",
          });
        }
        try {
          return await ready;
        } finally {
          if (
            --entry.waiting === 0 && !this.#stopped &&
            !entry.controller.signal.aborted
          ) {
            await this.#acquire(entry, queue);
            entry.controller.signal.throwIfAborted();
            this.#progress(entry, { phase: "running", code: "working" });
          }
        }
      },
      beforeEffect: () => {
        entry.controller.signal.throwIfAborted();
        this.#checkpoint(entry, (record) => {
          entry.controller.signal.throwIfAborted();
          if (terminal(record)) throw new ReceiptRace();
          if (record.dispatched_at !== null) return;
          return {
            dispatched_at: this.#now(),
            owner_run: this.#run,
          };
        });
        entry.controller.signal.throwIfAborted();
        return Promise.resolve();
      },
      ...(recovering && entry.restarted && entry.policy.kind === "native" &&
        entry.policy.custody && {
        claimPendingReplyRecovery: (witness) => {
          this.#checkpoint(entry, (record) => {
            entry.controller.signal.throwIfAborted();
            if (terminal(record)) throw new ReceiptRace();
            return claimPendingReply(record, witness, this.#run, this.#now());
          });
          onReplay?.();
          entry.controller.signal.throwIfAborted();
          return Promise.resolve();
        },
      }),
      checkpoint: (kind, receipt) => {
        if (kind !== receipt.kind) {
          throw new TypeError("Checkpoint kind mismatch");
        }
        if (receipt.kind === contractCheckpointKind) {
          this.#checkpoint(
            entry,
            this.#receipt({
              kind: contractCheckpointKind,
              value: decodeContractCheckpoint(receipt.value),
            }),
          );
          return Promise.resolve();
        }
        if (!entry.policy.checkpoint) {
          throw new Error("Checkpoint encoder not registered");
        }
        this.#checkpoint(
          entry,
          (record) =>
            terminal(record)
              ? undefined
              : this.#receipt(entry.policy.checkpoint!(receipt)),
        );
        entry.controller.signal.throwIfAborted();
        return Promise.resolve();
      },
      local: (run, encode) => {
        if (
          entry.policy.kind !== "local" &&
          entry.policy.kind !== "prepared-local" &&
          !(entry.policy.kind === "native" &&
            entry.record.dispatched_at !== null &&
            entry.record.receipt_json !== null)
        ) {
          throw new Error("Not a local execution");
        }
        const result = this.options.registry.context.directStore().write(
          (tx) => {
            const value = run(tx);
            const receipt = encode(value);
            const verified = entry.policy.completion
              ? entry.policy.completion(receipt)
              : entry.policy.receipt(value, entry.record);
            if (canonicalRequest(receipt) !== canonicalRequest(verified)) {
              throw new Error("Receipt encoder mismatch");
            }
            const record = this.options.receipts.transition(
              entry.record,
              entry.record.seq,
              {
                state: "succeeded",
                ...this.#receipt(receipt),
                updated_at: this.#now(),
              },
              tx,
            );
            return { record, value };
          },
        );
        entry.record = result.record;
        this.#observe(entry);
        return result.value;
      },
    };
  }
  #receipt(
    receipt: ReceiptData,
  ): Pick<RequestRecord, "receipt_kind" | "receipt_json"> {
    const encoded: { kind: string; value: unknown } = receipt;
    return {
      receipt_kind: encoded.kind,
      receipt_json: canonicalRequest(encoded.value),
    };
  }
  #read(
    entry: Entry,
    recipient: RequestRecipient,
    start: () => void,
    execution: RequestExecution,
    ownership: AbortSignal,
  ): Promise<unknown> {
    const prepared = entry.prepared!;
    const view = entry.view;
    const method = entry.record.method;
    const demand = {
      connection: connectionKey(entry.record.principal, recipient),
      signal: AbortSignal.any([entry.controller.signal, ownership]),
    };
    const admit = () => {
      this.#admitRead(entry);
      start();
      if (!terminal(entry.record)) {
        this.#progress(entry, { phase: "running", code: "working" });
      }
    };
    const delivery: ReadDelivery<ReadLane> = {
      progress: (value: RequestProgress) => this.#progress(entry, value),
      publish: (frame: LoadChunk) => {
        // An attached receipt owns its chunks at the captured ingress epoch.
        // A view change does not detach the receipt or relabel its chunks.
        if (!entry.recipients.has(recipient)) return;
        const { clientID, key, window, origin } = entry.ref;
        recipient.lease.publish?.({
          ...frame,
          request: { clientID, key, window, ...(origin && { origin }) },
        });
      },
      schedule: this.options.bootstrap || !this.options.log
        ? undefined
        : (event, classification, previousClassification) =>
          this.#logSchedule(
            event,
            entry.ref.key,
            entry.record.scope_session,
            entry.lane,
            classification,
            previousClassification,
          ),
    };
    const transcript = isTranscriptRead(method);
    const run = async (
      signal: AbortSignal,
      lane: ReadLane,
      shared: typeof delivery,
    ) => {
      if (this.options.bootstrap) {
        // The HTTP adapter must finish the acceptance turn before invoking
        // a deferred read. Socket admission already publishes synchronously.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      const lifetime = this.#lifetime(entry, recipient, view);
      let waiting = 0;
      // A single I/O operation can serve several receipts. Neither progress
      // nor cancellation can be owned by whichever receipt supplied run().
      return await prepared.run(
        {
          ...execution,
          signal,
          progress: shared.progress,
          admission: lane === "current" || lane === "attention"
            ? "interactive"
            : "background",
          wait: async <T>(ready: Promise<T>): Promise<T> => {
            if (waiting++ === 0) {
              shared.progress({ phase: "waiting", code: "working" });
            }
            try {
              return await ready;
            } finally {
              if (--waiting === 0 && !signal.aborted) {
                shared.progress({ phase: "running", code: "working" });
              }
            }
          },
        },
        lifetime && {
          ...lifetime,
          signal: AbortSignal.any([signal, lifetime.signal]),
          publish: lifetime.publish && ((frame) => {
            if (frame.t === "load.chunk") shared.publish(frame);
            else lifetime.publish!(frame);
          }),
        },
      );
    };
    const result = transcript
      ? this.#transcripts.read(
        {
          ...demand,
          sessionID: entry.record.scope_session!,
          variant: JSON.stringify([
            method,
            entry.record.fingerprint,
            view?.epoch,
          ]),
          view: () => recipient.lease.view?.(),
        },
        admit,
        run,
        delivery,
      )
      : this.#transcripts.background(
        {
          ...demand,
          method,
          variant: JSON.stringify([
            prepared.semanticKey ?? entry.record.fingerprint,
            // An explicitly released watch is a different acquisition per receipt.
            entry.policy.lifetime === "request" ? identity(entry.record) : null,
            entry.policy.kind === "read" ? view?.epoch : undefined,
          ]),
          ordered: entry.policy.kind === "lease" &&
            entry.policy.lifetime !== "request",
        },
        admit,
        run,
        delivery,
      );
    return result;
  }
  #schedule(entry: Entry, recover: boolean, afterWake = false): void {
    if (
      entry.work || this.#stopped || this.#storagePending.has(entry)
    ) return;
    if (entry.parked?.native && !afterWake) return;
    if (entry.target && !terminal(entry.record)) {
      if (!entry.prepared && !recover) return;
      this.#releaseExpiredTargetHeads(entry.target, entry);
      if (this.#targetHead(entry.target) !== entry) {
        return;
      }
    }
    this.#unpark(entry);
    const scope = entry.record.scope_session;
    const owner = [...entry.recipients.keys()].find((recipient) =>
      !recipient.lease.signal.aborted
    );
    if (owner) {
      entry.view = entry.recipients.get(owner)?.view;
      entry.lane = requestLane(entry.policy, {
        method: entry.record.method,
        sessionID: scope,
        selected: entry.view?.selected,
      });
    }
    const scheduled = scheduledRead(
      entry.policy,
      entry.lane,
      entry.record.method,
    );
    if (scheduled && !owner && entry.prepared) return;
    const ownerAbort = scheduled && owner ? new AbortController() : undefined;
    const ownership = ownerAbort && owner
      ? AbortSignal.any([ownerAbort.signal, owner.lease.signal])
      : undefined;
    if (
      ownership && entry.lastConnection !== undefined &&
      entry.lastConnection !== owner?.lease.id &&
      entry.policy.kind === "lease" && entry.policy.lifetime !== "request"
    ) {
      // Replaying an old connection-owned lease must not apply its stale
      // demand to a new connection. Feature recovery decides its receipt.
      recover = true;
    }
    entry.owner = owner;
    entry.lastConnection = owner?.lease.id ?? entry.lastConnection;
    entry.ownerAbort = ownerAbort;
    // Read/lease lifetimes never acquire an effect turn. A readiness wait yields
    // that turn, while native effects retain their independent I/O ordering.
    const queue = scope &&
        (entry.policy.kind === "local" ||
          entry.policy.kind === "prepared-local" ||
          entry.policy.kind === "native") &&
        entry.policy.priority !== "interrupt"
      ? JSON.stringify([entry.record.principal, scope])
      : undefined;
    const order = entry.policy.kind === "native" && scope &&
        entry.policy.priority !== "interrupt"
      ? JSON.stringify([entry.record.principal, scope])
      : undefined;
    entry.queue = queue;
    const predecessor = order ? this.#nativeEffects.get(order) : undefined;
    // Reserve ready work in admission order, but never reserve a turn while
    // waiting for another effect's semantic ordering permission.
    const admitted = predecessor ? undefined : this.#acquire(entry, queue);
    const cancelled = entry.prepared?.cancelled?.(owner?.lease);
    const cancelSignal = ownership
      ? AbortSignal.any([entry.controller.signal, ownership])
      : entry.controller.signal;
    if (cancelled) {
      if (cancelSignal.aborted) cancelled();
      else cancelSignal.addEventListener("abort", cancelled, { once: true });
    }
    let reconcile = false;
    let replayed = false;
    const work = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(
      async () => {
        await predecessor;
        if (this.#stopped || entry.controller.signal.aborted) {
          await admitted;
          this.#yield(entry);
          return;
        }
        await (admitted ?? this.#acquire(entry, queue));
        if (this.#stopped || entry.controller.signal.aborted) {
          this.#yield(entry);
          return;
        }
        const execution = this.#execution(entry, queue, recover, () => {
          replayed = true;
        });
        const started = this.#edge;
        const startTimer = () =>
          entry.timer = setTimeout(() => {
            try {
              if (this.#refresh(entry)) return;
              if (!terminal(entry.record)) {
                this.#progress(entry, {
                  phase: entry.record.dispatched_at === null
                    ? "waiting"
                    : "reconciling",
                  code: entry.record.dispatched_at === null
                    ? "working"
                    : "checking-outcome",
                });
              }
            } catch (error) {
              if (storageProblem(error)) this.#storagePending.add(entry);
              else this.options.diagnostic?.(crypto.randomUUID(), error);
            }
          }, this.options.policy.livenessms);
        if (!scheduled) startTimer();
        try {
          ownership?.throwIfAborted();
          const migratingSession = this.options.registry.shouldParkForMigration(
              entry.policy.kind,
            )
            ? this.options.registry.resolveSessionID({
              sessionID: entry.record.scope_session ?? undefined,
              resource: entry.record.scope_resource ?? undefined,
            })
            : undefined;
          while (
            migratingSession &&
            this.options.registry.migrating.isMigrating(migratingSession)
          ) {
            await execution.wait!(
              this.options.registry.migrating.wait(
                migratingSession,
                entry.controller.signal,
              ),
            );
          }
          if (recover) {
            const recovery = entry.policy.recover(
              this.options.registry.context,
              entry.record,
              ownership ? { ...execution, signal: cancelSignal } : execution,
            );
            // Custody recovery does its own yielded reads and fenced effect;
            // don't wrap and hold its continuation outside the executing turn.
            const recovered = await (entry.policy.custody
              ? recovery
              : execution.wait!(recovery));
            if (this.#stopped) {
              return;
            }
            ownership?.throwIfAborted();
            if (recovered.state === "pending") {
              if (
                afterWake && entry.policy.kind === "native" &&
                recovered.progress.code === "checking-outcome"
              ) {
                throw new ExecutionFailure({
                  code: "native.unknown",
                  retry: "none",
                  facts: {
                    outcome: "unknown",
                    reason:
                      "Could not confirm the operation's outcome. It was not repeated.",
                  },
                });
              }
              await this.#progress(entry, recovered.progress);
              return;
            }
            if (recovered.state === "complete") {
              if (waitingAdmission(entry)) {
                this.#admitRead(entry);
              }
              await this.#complete(entry, recovered.result);
              return;
            }
            if (entry.policy.kind !== "read") {
              await this.#progress(entry, {
                phase: "reconciling",
                code: "checking-outcome",
              });
              return;
            }
          }
          if (!entry.prepared) {
            await this.#progress(entry, {
              phase: "waiting",
              code: "input-required",
            });
            return;
          }
          if (
            entry.record.owner_run !== null &&
            entry.record.owner_run !== this.#run && !terminal(entry.record)
          ) {
            this.#refresh(entry);
            return;
          }
          if (!scheduled && !terminal(entry.record)) {
            this.#progress(entry, {
              phase: "running",
              code: "working",
            });
            entry.controller.signal.throwIfAborted();
          }
          const result = scheduled && owner && ownership
            ? await this.#read(entry, owner, startTimer, execution, ownership)
            : await entry.prepared.run(execution, this.#lifetime(entry, owner));
          if (this.#stopped || entry.record.state === "released") return;
          ownership?.throwIfAborted();
          if (
            (entry.policy.kind === "local" ||
              entry.policy.kind === "prepared-local") &&
            entry.record.state !== "succeeded"
          ) throw new Error("Local handler omitted atomic completion");
          this.#complete(entry, result);
        } catch (error) {
          if (this.#stopped || entry.record.state === "released") return;
          this.#yield(entry);
          const cause = error;
          if (cause instanceof ReceiptRace) return;
          if (ownership?.aborted) {
            await this.#progress(entry, {
              phase: "waiting",
              code: entry.prepared ? "working" : "input-required",
            });
            return;
          }
          const failure = () => this.#executionFailure(entry, cause);
          if (storageProblem(cause)) {
            // The durable state is authoritative. A failed commit is not a
            // terminal result, and trying to persist that failure can fail too.
            this.#storagePending.add(entry);
            failure();
            return;
          }
          // A losing CAS is ownership evidence, never a failed user action.
          if (this.#refresh(entry)) return;
          if (entry.record.state === "succeeded") {
            if (!isCancellation(cause)) failure();
            await this.#progress(entry, {
              phase: "waiting",
              code: "publishing",
            });
            return;
          }
          if (
            cause instanceof NativeReadinessPending &&
            entry.policy.kind === "native" &&
            (!recover && entry.record.dispatched_at === null ||
              recover && entry.policy.custody &&
                entry.policy.recoverOnStart?.(entry.record))
          ) {
            const unavailable = cause.harnessIDs.length === 1
              ? this.options.registry.nativeUnavailable(cause.harnessID)
              : undefined;
            if (unavailable) await this.#fail(entry, unavailable);
            else await this.#park(entry, cause.harnessIDs, started, true);
          } else if (
            cause instanceof OperationFailure &&
            cause.outcome === "unavailable" &&
            (cause instanceof RoutedHarnessFailure ||
              entry.policy.kind === "read")
          ) {
            failure();
            await this.#waitUnavailable(entry, cause, started);
          } else if (
            shouldReconcileUnknownEffect({
              dispatched: entry.record.dispatched_at !== null,
              recover,
              replayed,
              reconcileUnknown: !!entry.policy.reconcileUnknown,
              hasCustody: !!entry.policy.custody,
              recoversOnStart: !!entry.policy.recoverOnStart?.(entry.record),
              isUnknownOutcome: cause instanceof OperationFailure &&
                cause.outcome === "unknown",
            })
          ) {
            failure();
            if (
              cause instanceof RoutedHarnessFailure &&
              !this.options.registry.harnessConnected(cause.harnessID)
            ) {
              await this.#park(entry, cause.harnessID, started);
            } else {
              await this.#progress(entry, {
                phase: "reconciling",
                code: "checking-outcome",
              });
              reconcile = true;
            }
          } else if (
            entry.record.dispatched_at !== null &&
            !(cause instanceof ExecutionFailure) &&
            !(cause instanceof OperationFailure && cause.outcome === "rejected")
          ) {
            if (!isCancellation(cause)) failure();
            await this.#progress(entry, {
              phase: "reconciling",
              code: "checking-outcome",
            });
          } else {
            await this.#fail(entry, cause);
          }
        } finally {
          this.#yield(entry);
          clearTimeout(entry.timer);
          entry.timer = undefined;
          if (terminal(entry.record) || entry.record.dispatched_at !== null) {
            entry.prepared = undefined;
          }
        }
      },
    ).catch((error) => {
      if (storageProblem(error) || error instanceof ReceiptRace) {
        this.#writeProblem(entry, error);
      } else throw error;
    });
    entry.work = work;
    this.#jobs.add(work);
    if (order) {
      this.#nativeEffects.set(order, work);
    }
    const finish = () => {
      if (cancelled) {
        cancelSignal.removeEventListener("abort", cancelled);
      }
      this.#jobs.delete(work);
      entry.work = undefined;
      entry.owner = undefined;
      entry.ownerAbort = undefined;
      if (order && scope) {
        this.#settleSessionEffect(order, work, entry.record.principal, scope);
      }
      this.#releaseTarget(entry);
      this.#retire(entry);
      if (!terminal(entry.record)) {
        if (
          reconcile || ownership?.aborted &&
            [...entry.recipients.keys()].some((recipient) =>
              !recipient.lease.signal.aborted
            )
        ) this.#resume(entry);
        else this.#resumeParked(entry);
      }
    };
    void work.then(finish, finish);
  }
  #executionFailure(entry: Entry, cause: unknown): PublicFailure {
    return this.#failure(cause, entry.record.method, {
      sessionID: entry.record.scope_session ?? undefined,
      directory: entry.record.scope_directory ?? undefined,
    }, entry.ref.origin);
  }
  #fail(entry: Entry, cause: unknown): void | Promise<void> {
    const published = this.#executionFailure(entry, cause);
    return this.#transition(entry, {
      state: "failed",
      ...(entry.policy.recoverOnStart?.(entry.record) && entry.policy.custody
        ? { receipt_kind: null, receipt_json: null }
        : {}),
      error_code: published.code,
      error_retry: published.retry,
      error_field: published.field ?? null,
      diagnostic_id: published.diagnosticID,
      error_facts: JSON.stringify(published.facts),
    }, () =>
      this.#emit(entry, {
        t: "request.result",
        ref: entry.ref,
        seq: entry.record.seq,
        outcome: { ok: false, error: published },
      }));
  }
  #isAbandonedInputWait(entry: Entry): boolean {
    return isUndispatchedInputWait(entry, this.#storagePending.has(entry));
  }
  #windowExpired(record: RequestRecord, now = this.#now()): boolean {
    return isAbandonedWindowExpired(
      record,
      this.options.receipts.windowInfo(record.window_id),
      now,
    );
  }
  #settleAbandonedInput(
    entry: Entry,
    reason: AbandonedInputReason,
    options: { retire?: boolean; scheduleNext?: boolean } = {},
  ): boolean {
    const { retire = true, scheduleNext = true } = options;
    if (!this.#isAbandonedInputWait(entry)) return false;
    try {
      this.#fail(entry, abandonedInputFailure(reason));
    } catch (error) {
      if (error instanceof ReceiptRace) {
        this.#refresh(entry);
        if (!terminal(entry.record)) return false;
      } else if (storageProblem(error)) {
        this.#writeProblem(entry, error);
        return false;
      } else {
        throw error;
      }
    }
    entry.prepared = undefined;
    this.#releaseTarget(entry, scheduleNext);
    if (retire) this.#retire(entry);
    return true;
  }
  #releaseExpiredTargetHeads(target: string, caller?: Entry): void {
    const now = this.#now();
    let released = false;
    for (;;) {
      const head = this.#targetHead(target);
      if (
        !head || head === caller ||
        !this.#isAbandonedInputWait(head) ||
        !this.#windowExpired(head.record, now)
      ) break;
      if (
        !this.#settleAbandonedInput(head, "expired", { scheduleNext: false })
      ) {
        break;
      }
      released = true;
    }
    if (released) {
      const next = this.#targetHead(target);
      if (next && next !== caller) this.#schedule(next, false);
    }
  }
  #supersedeAbandonedTargets(entry: Entry, scheduleCaller = false): void {
    const target = entry.target;
    if (
      !target || entry.restarted || !entry.prepared || terminal(entry.record)
    ) return;
    const queue = this.#targets.get(target);
    if (!queue) return;
    const priors: Entry[] = [];
    for (const prior of queue) {
      if (prior === entry) break;
      if (
        canSupersedeRestartedInputWait(prior, this.#storagePending.has(prior))
      ) {
        priors.push(prior);
      }
    }
    if (!priors.length) return;
    const now = this.#now();
    let released = false;
    for (const prior of priors) {
      const reason: AbandonedInputReason =
        this.#windowExpired(prior.record, now) ? "expired" : "superseded";
      if (
        this.#settleAbandonedInput(prior, reason, { scheduleNext: false })
      ) {
        released = true;
      }
    }
    if (released) {
      const head = this.#targetHead(target);
      if (head && (scheduleCaller || head !== entry)) {
        this.#schedule(head, false);
      }
    }
  }
  #targetHead(target: string): Entry | undefined {
    return this.#targets.get(target)?.values().next().value;
  }
  #releaseTarget(entry: Entry, scheduleNext = true): void {
    const target = entry.target;
    if (!target || !terminal(entry.record)) return;
    const queue = this.#targets.get(target)!;
    const wasFirst = this.#targetHead(target) === entry;
    queue.delete(entry);
    entry.target = undefined;
    if (!queue.size) this.#targets.delete(target);
    if (!scheduleNext) return;
    const next = wasFirst ? this.#targetHead(target) : undefined;
    if (next) this.#schedule(next, false);
  }
  #complete(entry: Entry, result: unknown): void {
    if (!terminal(entry.record)) {
      this.#transition(entry, (record) => {
        const receipt = entry.policy.receipt(result, record);
        return {
          state: "succeeded",
          ...(receipt ? this.#receipt(receipt) : {}),
        };
      });
    }
    if (entry.record.state !== "succeeded" || this.#stopped) return;
    const taskProjection = entry.policy.taskProjection?.(entry.record);
    const outcome = {
      ok: true as const,
      result,
      ...(taskProjection && { taskProjection }),
    };
    const size = bytes(result) + (taskProjection ? bytes(taskProjection) : 0);
    this.#dropResult(entry);
    if (size <= this.options.policy.resultbytes) {
      for (const other of this.#entries.values()) {
        if (this.#resultBytes + size <= this.options.policy.resultbytes) break;
        this.#dropResult(other);
        this.#retire(other);
      }
      entry.result = { outcome, bytes: size };
      this.#resultBytes += size;
    }
    this.#emit(entry, {
      t: "request.result",
      ref: entry.ref,
      seq: entry.record.seq,
      outcome,
    });
  }
  #retire(entry: Entry): void {
    if (terminal(entry.record)) this.#unpark(entry);
    if (
      terminal(entry.record) && !entry.result && !entry.recipients.size &&
      !entry.work
    ) {
      const key = identity(entry.record);
      if (this.#entries.get(key) === entry) {
        this.#entries.delete(key);
      }
      this.#observe(entry);
    }
  }
  #lifetime(
    entry: Entry,
    recipient: RequestRecipient | undefined,
    view = entry.view,
  ): RequestLifetime | undefined {
    if (!recipient || entry.policy.lifetime !== "request") {
      if (recipient && entry.policy.kind === "read" && view) {
        return { ...recipient.lease, view: () => view };
      }
      return recipient?.lease;
    }
    const key = identity(entry.record),
      owners = this.#leases.get(key) ?? new Map();
    const existing = owners.get(recipient);
    if (existing) return existing.lifetime;
    const controller = new AbortController(), releases = new Set<() => void>();
    let detach = () => {};
    const close = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      detach();
      for (const release of releases) {
        try {
          release();
        } catch (cause) {
          this.options.diagnostic?.(crypto.randomUUID(), cause);
        }
      }
      releases.clear();
      owners.delete(recipient);
      if (!owners.size) this.#leases.delete(key);
    };
    const lifetime: RequestLifetime = {
      id: JSON.stringify([
        recipient.lease.id,
        entry.ref.clientID,
        entry.ref.key,
      ]),
      signal: controller.signal,
      publish: recipient.lease.publish,
      view: view ? () => view : undefined,
      entries: recipient.lease.entries,
      defer(release) {
        if (controller.signal.aborted) release();
        else releases.add(release);
        return () => {
          releases.delete(release);
        };
      },
    };
    owners.set(recipient, { lifetime, ref: { ...entry.ref }, close });
    this.#leases.set(key, owners);
    const detached = recipient.lease.defer(close);
    if (typeof detached === "function") detach = detached;
    return lifetime;
  }
  #dropResult(entry: Entry): void {
    this.#resultBytes -= entry.result?.bytes ?? 0;
    entry.result = undefined;
  }
  detach(recipient: RequestRecipient): void {
    this.cancelTranscriptResume(recipient);
    for (const owners of this.#leases.values()) owners.get(recipient)?.close();
    for (const entry of this.#entries.values()) {
      this.#detachEntry(entry, recipient);
      this.#retire(entry);
    }
  }
  async idle(): Promise<void> {
    while (this.#jobs.size) await Promise.all([...this.#jobs]);
    await this.#transcripts.idle();
  }
  storageRecovered(): void {
    if (this.#stopped) return;
    for (const entry of [...this.#storagePending]) {
      if (entry.work) continue;
      try {
        const current = this.options.receipts.get(entry.record);
        if (!current) {
          throw new Error("Missing receipt during storage recovery");
        }
        this.#refresh(entry, current);
      } catch (error) {
        // One failed read cannot authorize execution or retire this retry.
        // Continue to any other receipts that can be refreshed this time.
        try {
          this.options.diagnostic?.(crypto.randomUUID(), error);
        } catch { /* Diagnostics do not own recovery. */ }
        continue;
      }
      this.#storagePending.delete(entry);
      if (
        this.#isAbandonedInputWait(entry) &&
        this.#windowExpired(entry.record)
      ) {
        this.#settleAbandonedInput(entry, "expired");
        continue;
      }
      if (entry.target) {
        if (entry.prepared && !entry.restarted && !terminal(entry.record)) {
          this.#supersedeAbandonedTargets(entry);
        } else if (canSupersedeRestartedInputWait(entry)) {
          const queue = this.#targets.get(entry.target);
          if (queue) {
            let after = false;
            for (const follower of queue) {
              if (follower === entry) {
                after = true;
                continue;
              }
              if (
                after && !follower.restarted && follower.prepared &&
                !terminal(follower.record)
              ) {
                this.#supersedeAbandonedTargets(follower, true);
                break;
              }
            }
          }
          if (terminal(entry.record)) continue;
        }
      }
      this.#releaseTarget(entry);
      if (
        !terminal(entry.record) ||
        entry.record.state === "succeeded" && !entry.result &&
          entry.recipients.size
      ) {
        this.#schedule(
          entry,
          entry.record.dispatched_at !== null || terminal(entry.record),
        );
      }
      this.#retire(entry);
    }
  }
  maintenance(): number {
    if (this.#stopped) return 0;
    // The recovery edge may arrive while a job is still unwinding, or a
    // receipt read can fail without producing another availability edge.
    if (!this.options.registry.availability.status().degraded) {
      this.storageRecovered();
    }
    const now = this.#now(), limit = this.options.policy.sweepbatch;
    this.#maintenance ??= this.#entries.values();
    for (let count = 0; count < limit; count++) {
      const next = this.#maintenance.next();
      if (next.done) {
        this.#maintenance = undefined;
        break;
      }
      const entry = next.value;
      if (
        this.#isAbandonedInputWait(entry) &&
        this.#windowExpired(entry.record, now)
      ) {
        this.#settleAbandonedInput(entry, "expired");
      }
      if (terminal(entry.record) && entry.record.retention_until <= now) {
        this.#dropResult(entry);
        entry.recipients.clear();
        this.#retire(entry);
      }
    }
    return this.options.receipts.sweep(now, limit);
  }
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#shutdown.abort();
    this.#sessionEffectListeners.clear();
    for (const owners of this.#leases.values()) {
      for (const lease of owners.values()) {
        lease.close();
      }
    }
    for (const entry of this.#entries.values()) {
      clearTimeout(entry.timer);
      entry.recipients.clear();
      entry.controller.abort();
    }
    await this.idle();
    for (const entry of this.#entries.values()) {
      if (!terminal(entry.record) && entry.record.dispatched_at !== null) {
        try {
          this.#transition(entry, {
            state: "reconciling",
            progress_code: "checking-outcome",
          });
        } catch (error) {
          if (
            !storageProblem(error) &&
            !(error instanceof ReceiptRace)
          ) throw error;
        }
      }
    }
    this.#entries.clear();
    this.#targets.clear();
    this.#parked.clear();
    this.#ready.clear();
    this.#readable.clear();
    this.#operations.clear();
    this.#storagePending.clear();
    this.#resultBytes = 0;
  }
}
