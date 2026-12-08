// SPDX-License-Identifier: LGPL-3.0-only
import {
  canonicalRequest,
  createRequestMetadata,
  isCancellation,
  MAX_CLIENT_FRAME_BYTES,
  OperationFailure,
  requestFingerprint,
  requestRef,
} from "@otk/protocol";
import type {
  PublicFailure,
  ReceiptData,
  RequestControl,
  RequestEvent,
  RequestPolicy,
  RequestProgress,
  RequestRef,
  RequestWindow,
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
  admitBackgroundRead,
  needsAdmissionScope,
  RequestAdmission,
  type RequestLane,
  requestLane,
} from "./admission.ts";
import {
  NativeReadinessPending,
  RoutedHarnessFailure,
} from "./harness-failure.ts";
import { storageProblem } from "@otk/store";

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
interface Entry {
  record: RequestRecord;
  ref: RequestRef;
  policy: RpcExecutionPolicy<never, unknown>;
  lane: RequestLane;
  prepared?: PreparedRequest;
  controller: AbortController;
  recipients: Map<RequestRecipient, RequestRef>;
  bytes: number;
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
  parked?: { harnessID: string; after: number; native: boolean };
}
export interface CoordinatorOptions {
  registry: RpcRegistry;
  receipts: RequestRepository;
  policy: RequestPolicy;
  clock?: () => number;
  diagnostic?: (id: string, cause: unknown, operation?: string) => void;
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
const terminal = (record: RequestRecord) =>
  ["succeeded", "failed", "released"].includes(record.state);
/** S22: what a received OTK operation means for its target's state. */
export type OperationAttention = "working" | "blocked";
export interface OperationTarget {
  kind: "session" | "directory";
  id: string;
}
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value) ?? "null").byteLength;

/** One admission/execution owner, independent of socket and presentation lifetimes. */
export class RequestCoordinator {
  #entries = new Map<string, Entry>();
  #load = new RequestAdmission();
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
  #edge = 0;
  // Preserve each sender's input order before asynchronous fingerprints finish.
  // This orders admission only; execution/readiness remains independently scoped.
  #admissions = new Map<string, Promise<void>>();
  // Semantic effect ordering is distinct from the yielded executing turn.
  #nativeEffects = new Map<string, Promise<void>>();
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
  #metadata = createRequestMetadata();
  constructor(readonly options: CoordinatorOptions) {}
  /** Readiness is an edge from a particular harness, not a socket event. */
  wake(harnessID: string, generation: string): void {
    if (
      this.#stopped || this.#ready.get(harnessID)?.generation === generation
    ) {
      return;
    }
    this.#ready.set(harnessID, { generation, edge: ++this.#edge });
    for (const entry of this.#parked.get(harnessID) ?? []) {
      this.#resumeParked(entry);
    }
  }
  #park(entry: Entry, harnessID: string, after: number, native = false): void {
    const entries = this.#parked.get(harnessID) ?? new Set<Entry>();
    this.#parked.set(harnessID, entries);
    entries.add(entry);
    entry.parked = { harnessID, after, native };
    this.#progress(entry, { phase: "waiting", code: "backend-unavailable" });
  }
  #waitUnavailable(
    entry: Entry,
    cause: OperationFailure,
    started: number,
  ): void {
    if (cause instanceof RoutedHarnessFailure) {
      this.#park(entry, cause.harnessID, started);
    } else {
      // Without a harness readiness edge to wait for, leave the read resumable.
      this.#progress(entry, { phase: "waiting", code: "working" });
    }
  }
  #unpark(entry: Entry): void {
    if (!entry.parked) return;
    const { harnessID } = entry.parked;
    const entries = this.#parked.get(harnessID)!;
    entries.delete(entry);
    if (!entries.size) this.#parked.delete(harnessID);
    entry.parked = undefined;
  }
  #resumeParked(entry: Entry): void {
    if (terminal(entry.record)) return;
    const parked = entry.parked;
    if (!parked) return;
    if (parked.native) {
      const failure = this.options.registry.nativeUnavailable(parked.harnessID);
      if (failure) {
        this.#fail(entry, failure);
        this.#retainInput(entry, 0);
        entry.prepared = undefined;
        this.#retire(entry);
        return;
      }
    }
    const ready = this.#ready.get(parked.harnessID);
    if ((ready?.edge ?? 0) > parked.after) this.#resume(entry, true);
  }
  /** Publish a definite no-dispatch result before the failed owner is retired. */
  settleNativeUnavailable(harnessID: string): void {
    for (const entry of this.#parked.get(harnessID) ?? []) {
      if (entry.parked?.native) this.#resumeParked(entry);
    }
  }
  #resume(entry: Entry, afterWake = false): void {
    this.#schedule(
      entry,
      entry.record.dispatched_at !== null || terminal(entry.record),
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
      const [owner, kind, id] = JSON.parse(key) as [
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
        const policy = this.options.registry.policy(record.method);
        if (!policy) throw new Error("Missing recovery registration");
        const ref = {
          clientID: record.client_id,
          key: record.intent_key,
          window: record.window_id,
          id: crypto.randomUUID(),
        };
        const entry = this.#entry(record, ref, policy);
        if (record.execution === "lease") {
          this.#transition(entry, { state: "released" });
        } else if (
          record.dispatched_at !== null || policy.recoverOnStart?.(record)
        ) this.#schedule(entry, true);
        else {
          this.#transition(entry, {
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
        bytes: 0,
        waiting: 0,
      };
      this.#entries.set(id, entry);
      if (lane === "background" && !terminal(record)) {
        this.#load.adjust(record.principal, 1, 0);
      }
      // Admission (including startup replay) is in durable receipt order.
      // Keep this claim even when an earlier write lacks input or storage.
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
  #transition(entry: Entry, patch: Partial<RequestRecord>): void {
    this.#replaceRecord(
      entry,
      this.options.receipts.transition(
        entry.record,
        entry.record.seq,
        { ...patch, updated_at: this.#now() },
      ),
    );
    this.#observe(entry);
  }
  #replaceRecord(entry: Entry, record: RequestRecord): void {
    if (entry.lane === "background") {
      this.#load.adjust(
        record.principal,
        Number(terminal(entry.record)) - Number(terminal(record)),
        0,
      );
    }
    entry.record = record;
  }
  #retainInput(entry: Entry, bytes: number): void {
    if (entry.lane === "background") {
      this.#load.adjust(entry.record.principal, 0, bytes - entry.bytes);
    }
    entry.bytes = bytes;
  }
  #setLane(entry: Entry, lane: RequestLane): void {
    if (entry.lane === lane) return;
    if (entry.lane === "background" || lane === "background") {
      const direction = lane === "background" ? 1 : -1;
      this.#load.adjust(
        entry.record.principal,
        terminal(entry.record) ? 0 : direction,
        direction * entry.bytes,
      );
    }
    entry.lane = lane;
  }
  /** Metadata-only writes advance the durable sequence too. Advance the
   * recipient cursor without requiring a replay of the original request. */
  #checkpoint(entry: Entry, patch: Partial<RequestRecord>): void {
    this.#transition(entry, patch);
    for (const [recipient, ref] of entry.recipients) {
      this.#snapshot(entry, recipient, ref, true);
    }
  }
  #refresh(
    entry: Entry,
    current = this.options.receipts.get(entry.record),
  ): boolean {
    if (!current || current.seq === entry.record.seq) return false;
    this.#replaceRecord(entry, current);
    this.#observe(entry);
    for (const [recipient, ref] of entry.recipients) {
      this.#snapshot(entry, recipient, ref, true);
    }
    return true;
  }
  #emit(entry: Entry, event: RequestEvent): void {
    for (const [recipient, ref] of entry.recipients) {
      try {
        recipient.send({ ...event, ref });
      } catch {
        entry.recipients.delete(recipient);
      }
    }
  }
  #progress(entry: Entry, progress: RequestProgress): void {
    // Keep the exact prompt POST witness in resumable metadata when the
    // generic coordinator later yields or reacquires its working turn.
    if (
      progress.code === "working" &&
      entry.record.progress_code === "prompt-attempted"
    ) {
      progress = { ...progress, code: "prompt-attempted" };
    }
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
    this.#transition(entry, {
      state: progress.phase,
      ...(progress.phase === "running" ? { owner_run: this.#run } : {}),
      progress_code: progress.code,
      progress_completed: progress.completed ?? null,
      progress_total: progress.total ?? null,
    });
    this.#emit(entry, {
      t: "request.progress",
      ref: entry.ref,
      seq: entry.record.seq,
      progress,
    });
  }
  #snapshot(
    entry: Entry,
    recipient: RequestRecipient,
    ref: RequestRef,
    replayed: boolean,
  ): void {
    const record = entry.record;
    try {
      recipient.send({
        t: "request.accepted",
        ref,
        seq: record.seq,
        acceptedAt: record.accepted_at,
        retentionUntil: record.retention_until,
        replayed,
      });
      if (record.state === "failed") {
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
              facts: record.error_facts ? JSON.parse(record.error_facts) : {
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
      entry.recipients.delete(recipient);
    }
  }
  async accept(
    principal: string,
    control: RequestControl,
    recipient: RequestRecipient,
  ): Promise<void> {
    if (!this.#started || this.#stopped) {
      throw new Error("Request coordinator is not admitting");
    }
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
        const record = this.options.receipts.get(keyOf(principal, ref));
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
          entry.recipients.delete(recipient);
          if (
            (policy.kind === "read" || policy.kind === "lease") &&
            !entry.recipients.size && !terminal(record)
          ) {
            entry.controller.abort();
            this.#transition(entry, { state: "released" });
          }
        } else if (control.t === "request.received") {
          if ("seq" in item && item.seq >= record.seq) {
            this.#dropResult(entry);
            entry.recipients.delete(recipient);
            this.#retire(entry);
          }
        } else {
          entry.recipients.set(recipient, ref);
          this.#snapshot(entry, recipient, ref, true);
          if (
            !entry.work &&
            (!terminal(entry.record) ||
              entry.record.state === "succeeded" && !entry.result &&
                entry.recipients.has(recipient))
          ) {
            this.#setLane(entry, lane);
            entry.view = view;
            this.#resume(entry);
          }
        }
      }
      return;
    }
    const ref = requestRef(control.ref, this.options.bootstrap);
    let admission: { ready: Promise<void>; release(): void } | undefined;
    let failureScope: { sessionID?: string; directory?: string } | undefined;
    try {
      const policy = this.options.registry.admissionPolicy(control.method);
      const key = keyOf(principal, ref);
      const limit = this.options.policy.inputbytes;
      const selected = view?.selected;
      const target = { method: control.method, selected };
      const definitivelyBackground = policy &&
        requestLane(policy, target) === "background" &&
        !needsAdmissionScope(control.method, selected);
      if (definitivelyBackground) {
        this.#checkFreshBackgroundCapacity(key);
      }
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
      if (lane === "background" && !definitivelyBackground) {
        this.#checkFreshBackgroundCapacity(key);
      }
      const canonical = canonicalRequest(control.params);
      const size = new TextEncoder().encode(canonical).byteLength;
      if (lane === "background") {
        admitBackgroundRead(lane, size > limit);
        this.#checkFreshBackgroundCapacity(key, size);
      } else if (size >= MAX_CLIENT_FRAME_BYTES) {
        throw new ExecutionFailure({
          code: "request.payload-too-large",
          retry: "new-intent",
        });
      }
      admission = this.#admission(principal, ref.clientID, lane);
      const [fingerprint] = await Promise.all([
        (this.options.fingerprint ?? requestFingerprint)(canonical),
        admission.ready,
      ]);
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
      if (
        lane === "background" &&
        (!old || !terminal(old) && old.dispatched_at === null)
      ) {
        // Hashes overlap, including across senders sharing this budget.
        const previous = this.#entries.get(identity(key));
        const previousBytes = previous?.lane === "background"
          ? previous.bytes
          : 0;
        admitBackgroundRead(
          lane,
          !old && this.#load.full(principal, this.options.policy.maxpending) ||
            !this.#load.fits(principal, limit, size - previousBytes),
        );
      }
      const now = this.#now(),
        window = this.options.receipts.windowInfo(ref.window);
      if (!old && (!window || window.expires_at <= now)) {
        throw new ExecutionFailure({ code: "request.expired", retry: "none" });
      }
      const scope = prepared.scope;
      const admitted = this.options.receipts.admit({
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
        scope_session: scope.sessionID ?? null,
        scope_directory: scope.directory ?? null,
        scope_resource: scope.resource ?? null,
        progress_code: "queued",
        progress_completed: null,
        progress_total: null,
        receipt_kind: null,
        receipt_json: null,
        error_code: null,
        error_retry: null,
        error_field: null,
        diagnostic_id: null,
        error_facts: null,
      });
      const entry = this.#entry(admitted.record, ref, prepared.execution, lane);
      if (entry.policy.kind === "native" && !terminal(entry.record)) {
        if (entry.record.dispatched_at === null) entry.prepared ??= prepared;
      } else if (
        entry.record.dispatched_at === null || entry.policy.kind === "read" ||
        terminal(entry.record)
      ) entry.prepared = prepared;
      this.#retainInput(
        entry,
        terminal(entry.record) || entry.record.dispatched_at !== null
          ? 0
          : size,
      );
      entry.recipients.set(recipient, ref);
      this.#snapshot(entry, recipient, ref, !admitted.inserted);
      if (
        !entry.work &&
        (!terminal(entry.record) ||
          entry.record.state === "succeeded" && !entry.result &&
            entry.recipients.has(recipient))
      ) {
        this.#setLane(entry, lane);
        entry.view = view;
        this.#schedule(
          entry,
          !admitted.inserted &&
            (entry.record.dispatched_at !== null || terminal(entry.record)),
        );
      }
    } catch (cause) {
      recipient.send({
        t: "request.rejected",
        ref,
        error: this.#failure(cause, control.method, failureScope, ref.origin),
      });
    } finally {
      admission?.release();
    }
  }
  #checkFreshBackgroundCapacity(key: ReceiptKey, size = 1): void {
    const { principal } = key;
    const { maxpending, inputbytes } = this.options.policy;
    // The cheapest preflight uses the minimum size of a canonical body.
    if (
      this.#load.full(principal, maxpending) ||
      !this.#load.fits(principal, inputbytes, size)
    ) {
      // Known intents still validate the original receipt identity.
      admitBackgroundRead("background", !this.options.receipts.get(key));
    }
  }
  #admission(principal: string, clientID: string, lane: RequestLane) {
    const key = JSON.stringify([principal, clientID, lane]);
    const ready = this.#admissions.get(key) ?? Promise.resolve();
    const released = Promise.withResolvers<void>();
    const tail = ready.then(() => released.promise);
    this.#admissions.set(key, tail);
    // A failed hash may release early; it must not unlink its predecessor.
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
    void work.then(() => {
      this.#jobs.delete(work);
      if (this.#nativeEffects.get(key) === work) {
        this.#nativeEffects.delete(key);
      }
    });
    return result;
  }
  #execution(entry: Entry, queue?: string): RequestExecution {
    return {
      principal: entry.record.principal,
      hasLiveWindow: this.#hasLiveWindow,
      get instanceID() {
        return entry.record.scope_instance ?? undefined;
      },
      get resourceID() {
        return entry.record.scope_resource ?? undefined;
      },
      pinInstance: (instanceID) => {
        entry.controller.signal.throwIfAborted();
        if (entry.record.scope_instance === instanceID) return;
        if (
          entry.policy.kind !== "native" || entry.record.scope_instance ||
          entry.record.dispatched_at !== null
        ) throw new Error("Cannot change a native receipt's instance");
        this.#checkpoint(entry, { scope_instance: instanceID });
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
        if (entry.record.dispatched_at === null) {
          this.#checkpoint(entry, {
            dispatched_at: this.#now(),
            owner_run: this.#run,
          });
        }
        return Promise.resolve();
      },
      checkpoint: (kind, receipt) => {
        if (!entry.policy.checkpoint) {
          throw new Error("Checkpoint encoder not registered");
        }
        const encoded: { kind: string; value: unknown } = receipt;
        if (kind !== encoded.kind) {
          throw new TypeError("Checkpoint kind mismatch");
        }
        this.#checkpoint(
          entry,
          this.#receipt(entry.policy.checkpoint(receipt)),
        );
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
        let next: RequestRecord | undefined;
        const result = this.options.registry.context.store.write((tx) => {
          const value = run(tx);
          const receipt = encode(value);
          if (
            canonicalRequest(receipt) !==
              canonicalRequest(
                entry.policy.completion
                  ? entry.policy.completion(receipt)
                  : entry.policy.receipt(value, entry.record),
              )
          ) throw new Error("Receipt encoder mismatch");
          next = this.options.receipts.transition(
            entry.record,
            entry.record.seq,
            {
              state: "succeeded",
              ...this.#receipt(receipt),
              updated_at: this.#now(),
            },
            tx,
          );
          return value;
        });
        this.#replaceRecord(entry, next!);
        this.#observe(entry);
        return result;
      },
    };
  }
  #receipt(
    receipt: ReceiptData,
  ): Pick<RequestRecord, "receipt_kind" | "receipt_json"> {
    // ReceiptData is feature-contributed. Runtime encoders are the registration's boundary.
    const encoded: { kind: string; value: unknown } = receipt;
    return {
      receipt_kind: encoded.kind,
      receipt_json: canonicalRequest(encoded.value),
    };
  }
  #schedule(entry: Entry, recover: boolean, afterWake = false): void {
    if (entry.work || this.#stopped || this.#storagePending.has(entry)) return;
    if (entry.parked?.native && !afterWake) return;
    if (entry.target && !terminal(entry.record)) {
      if (
        (!entry.prepared && !recover) ||
        this.#targetHead(entry.target) !== entry
      ) {
        return;
      }
    }
    this.#unpark(entry);
    const scope = entry.record.scope_session;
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
    const predecessor = order ? this.#nativeEffects.get(order) : undefined;
    // Reserve ready work in admission order, but never reserve a turn while
    // waiting for another effect's semantic ordering permission.
    const admitted = predecessor ? undefined : this.#acquire(entry, queue);
    const cancelled = entry.prepared?.cancelled?.(this.#lifetime(entry));
    if (cancelled) {
      if (entry.controller.signal.aborted) cancelled();
      else {entry.controller.signal.addEventListener("abort", cancelled, {
          once: true,
        });}
    }
    let reconcile = false;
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
        const execution = this.#execution(entry, queue);
        const started = this.#edge;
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
        try {
          if (recover) {
            const recovered = await execution.wait!(entry.policy.recover(
              this.options.registry.context,
              entry.record,
              execution,
            ));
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
              this.#progress(entry, recovered.progress);
              return;
            }
            if (recovered.state === "complete") {
              this.#complete(entry, recovered.result);
              return;
            }
            if (entry.policy.kind !== "read") {
              this.#progress(entry, {
                phase: "reconciling",
                code: "checking-outcome",
              });
              return;
            }
          }
          if (!entry.prepared) {
            this.#progress(entry, { phase: "waiting", code: "input-required" });
            return;
          }
          if (
            entry.record.owner_run !== null &&
            entry.record.owner_run !== this.#run && !terminal(entry.record)
          ) {
            this.#refresh(entry);
            return;
          }
          if (!terminal(entry.record)) {
            this.#progress(entry, { phase: "running", code: "working" });
          }
          const result = await entry.prepared.run(
            execution,
            this.#lifetime(entry),
          );
          if (this.#stopped || entry.record.state === "released") return;
          if (
            (entry.policy.kind === "local" ||
              entry.policy.kind === "prepared-local") &&
            entry.record.state !== "succeeded"
          ) throw new Error("Local handler omitted atomic completion");
          this.#complete(entry, result);
        } catch (cause) {
          if (this.#stopped || entry.record.state === "released") return;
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
            this.#progress(entry, { phase: "waiting", code: "publishing" });
            return;
          }
          if (
            cause instanceof NativeReadinessPending &&
            !recover && entry.policy.kind === "native" &&
            entry.record.dispatched_at === null
          ) {
            const unavailable = this.options.registry.nativeUnavailable(
              cause.harnessID,
            );
            if (unavailable) this.#fail(entry, unavailable);
            else this.#park(entry, cause.harnessID, started, true);
          } else if (
            cause instanceof OperationFailure &&
            cause.outcome === "unavailable" &&
            (cause instanceof RoutedHarnessFailure ||
              entry.policy.kind === "read")
          ) {
            failure();
            this.#waitUnavailable(entry, cause, started);
          } else if (
            entry.record.dispatched_at !== null && !recover &&
            entry.policy.reconcileUnknown &&
            cause instanceof OperationFailure &&
            cause.outcome === "unknown"
          ) {
            failure();
            if (
              cause instanceof RoutedHarnessFailure &&
              !this.options.registry.harnessConnected(cause.harnessID)
            ) {
              this.#park(entry, cause.harnessID, started);
            } else {
              this.#progress(entry, {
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
            this.#progress(entry, {
              phase: "reconciling",
              code: "checking-outcome",
            });
          } else {
            this.#fail(entry, cause);
          }
        } finally {
          this.#yield(entry);
          clearTimeout(entry.timer);
          entry.timer = undefined;
          if (terminal(entry.record) || entry.record.dispatched_at !== null) {
            this.#retainInput(entry, 0);
            entry.prepared = undefined;
          }
        }
      },
    ).catch((error) => {
      if (storageProblem(error)) this.#storagePending.add(entry);
      else throw error;
    });
    entry.work = work;
    this.#jobs.add(work);
    if (order) {
      this.#nativeEffects.set(order, work);
    }
    const finish = () => {
      if (cancelled) {
        entry.controller.signal.removeEventListener("abort", cancelled);
      }
      this.#jobs.delete(work);
      entry.work = undefined;
      if (order && this.#nativeEffects.get(order) === work) {
        this.#nativeEffects.delete(order);
      }
      this.#releaseTarget(entry);
      this.#retire(entry);
      if (!terminal(entry.record)) {
        if (reconcile) this.#resume(entry);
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
  #fail(entry: Entry, cause: unknown): void {
    const published = this.#executionFailure(entry, cause);
    this.#transition(entry, {
      state: "failed",
      error_code: published.code,
      error_retry: published.retry,
      error_field: published.field ?? null,
      diagnostic_id: published.diagnosticID,
      error_facts: JSON.stringify(published.facts),
    });
    this.#emit(entry, {
      t: "request.result",
      ref: entry.ref,
      seq: entry.record.seq,
      outcome: { ok: false, error: published },
    });
  }
  #targetHead(target: string): Entry | undefined {
    return this.#targets.get(target)?.values().next().value;
  }
  #releaseTarget(entry: Entry): void {
    const target = entry.target;
    if (!target || !terminal(entry.record)) return;
    const queue = this.#targets.get(target)!;
    const wasFirst = this.#targetHead(target) === entry;
    queue.delete(entry);
    entry.target = undefined;
    if (!queue.size) this.#targets.delete(target);
    const next = wasFirst ? this.#targetHead(target) : undefined;
    if (next) this.#schedule(next, false);
  }
  #complete(entry: Entry, result: unknown): void {
    if (!terminal(entry.record)) {
      const receipt = entry.policy.receipt(result, entry.record);
      this.#transition(entry, {
        state: "succeeded",
        ...(receipt ? this.#receipt(receipt) : {}),
      });
    }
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
        this.#retainInput(entry, 0);
      }
      this.#observe(entry);
    }
  }
  #lifetime(entry: Entry): RequestLifetime | undefined {
    const recipient = entry.recipients.keys().next().value;
    if (!recipient || entry.policy.lifetime !== "request") {
      if (recipient && entry.policy.kind === "read" && entry.view) {
        const view = entry.view;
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
    const view = entry.view;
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
    for (const owners of this.#leases.values()) owners.get(recipient)?.close();
    for (const entry of this.#entries.values()) {
      entry.recipients.delete(recipient);
      this.#retire(entry);
    }
  }
  async idle(): Promise<void> {
    while (this.#jobs.size) await Promise.all([...this.#jobs]);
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
    // The recovery edge may arrive while a job is still unwinding, or a
    // receipt read can fail without producing another availability edge.
    if (!this.options.registry.context.store.availability.status().degraded) {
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
    for (const owners of this.#leases.values()) {
      for (const lease of owners.values()) {
        lease.close();
      }
    }
    for (const entry of this.#entries.values()) {
      clearTimeout(entry.timer);
      entry.recipients.clear();
      if (!terminal(entry.record) && entry.record.dispatched_at !== null) {
        try {
          this.#transition(entry, {
            state: "reconciling",
            progress_code: "checking-outcome",
          });
        } catch (error) {
          if (!storageProblem(error)) throw error;
        }
      }
      entry.controller.abort();
    }
    await this.idle();
    this.#entries.clear();
    this.#load.clear();
    this.#targets.clear();
    this.#parked.clear();
    this.#ready.clear();
    this.#operations.clear();
    this.#storagePending.clear();
    this.#resultBytes = 0;
  }
}
