// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { randomID } from "@otk/protocol";
import {
  canonicalRequest,
  createRequestMetadata,
  isGuardedLayoutChoice,
  isSessionID,
  REQUEST_WINDOW_EXPIRED_FACTS,
  requestFailureFacts,
  requestRef,
} from "@otk/protocol";
import type {
  IntentIdentity,
  PublicFailure,
  RequestControl,
  RequestEvent,
  RequestPhase,
  RequestProgress,
  RequestRef,
  RequestWindow,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@otk/protocol";
import type { StorageProbe, StorageReconcileState } from "@otk/protocol";
import {
  type PersistedOwner,
  reconcilePersistedRecord,
  type StorageLookup,
} from "./storage-reconciliation.ts";
import {
  failureFeedback,
  type FailurePresenter,
  type Feedback,
  RequestFailure,
  RequestReleased,
} from "./failures.ts";
const requestMetadata = createRequestMetadata();

/** Preparation reserves identity, not transport authority. Welcome owns windows. */
export type ClientIntent = Omit<IntentIdentity, "window">;

export interface ChoiceAdmission {
  window: string;
  principal?: string;
}

export interface RequestOptions {
  /** No fallback notice; background work also skips browser reload custody. */
  presentation?:
    | "delivery"
    | "delivery-result"
    | "feature-owned"
    | "background";
  signal?: AbortSignal;
  intent?: ClientIntent;
  owner?: string;
  origin?: import("@otk/protocol").RequestOrigin;
  facts?: import("@otk/protocol").FailureFacts;
  /** A guarded choice keeps its own exact admission across documents. */
  choice?: {
    admission?: ChoiceAdmission;
    /** A replaced choice can still receive a reply, but must not resend input. */
    isCurrent?(): boolean;
    dispatched(admission: ChoiceAdmission): void;
  };
}
export interface OperationState {
  presentation?: RequestOptions["presentation"];
  ref: RequestRef;
  method: string;
  owner?: string;
  facts?: import("@otk/protocol").FailureFacts;
  phase: "sending" | RequestPhase | "succeeded" | "failed" | "released";
  connection:
    | "connected"
    | "reconnecting"
    | "authentication-required"
    | "client-outdated";
  seq: number;
  progress?: RequestProgress;
  error?: PublicFailure;
  feedbackDismissed?: true;
}
export interface Operation<R> {
  readonly state: Readonly<OperationState>;
  subscribe(listener: () => void): () => void;
  readonly result: Promise<R>;
  retry(): void;
  release(): void;
}
export interface RememberedRequests {
  version: 1;
  server: string;
  clientID: string;
  operations: (
    & Pick<
      OperationState,
      "ref" | "method" | "owner" | "seq" | "phase" | "presentation"
    >
    & { principal?: string }
  )[];
}
export interface RequestTrackerOptions {
  /** Production shell gates restored request authority on its batch evidence. */
  reconcileStorage?: boolean;
  send(frame: RequestControl): void;
  /** Independent HTTP/bootstrap and socket readiness share the same intent owner. */
  available?(frame: RequestControl): boolean;
  /** Retire the serving connection and obtain another welcome before read retry. */
  renewWindow?(): void;
  clientID?: string;
  server?: string;
  sidecarId?: string;
  /** Captured server wording supplied by its connection owner, not a selected view. */
  serverLabel?: string | (() => string);
  /** Borrow canonical keyed metadata at admission, never a mutable selected session. */
  sessionTitle?(sessionID: string): string | undefined;
  /** Opaque authenticated identity supplied by the transport composition. */
  principal?: string;
  storage?: { load(): unknown; save(value: RememberedRequests): void };
  diagnostic?: (cause: unknown) => void;
  /** Feature-composed lifetime classification; conservative mutation otherwise. */
  kind?: (method: string) => "read" | "mutation" | "lease";
}
interface Pending {
  choice?: RequestOptions["choice"];
  principal?: string;
  state: OperationState;
  params?: unknown;
  canonical?: string;
  operation: Operation<unknown>;
  listeners: Set<() => void>;
  resolve(value: unknown): void;
  reject(cause: Error): void;
  settled: boolean;
  submitted: boolean;
  snapshot: boolean;
  readRenewed: boolean;
  awaitingWindow: boolean;
  cleanup(): void;
}
const active = (state: OperationState) =>
  !["succeeded", "failed", "released"].includes(state.phase);

/** Passive bookkeeping mutations re-derive from live state on reload. */
export function isBookkeepingRequest(method: string): boolean {
  return requestMetadata.get(method)?.presentation === "bookkeeping";
}

/** Only legacy prompt sends carry cross-reload user-input recovery after settlement. */
export function hasSettledFailureRecovery(method: string): boolean {
  return method === "session.prompt";
}

/** Checkpoint active operations and undismissed settled failures with user-input recovery. */
export function shouldSnapshotOperation(
  state: Readonly<OperationState>,
): boolean {
  if (state.phase === "released" || state.phase === "succeeded") return false;
  if (state.feedbackDismissed) return false;
  if (state.phase === "failed") return hasSettledFailureRecovery(state.method);
  return true;
}

export type StoredOperationDisposition = "park" | "drop" | "resume" | "publish";

/** Separate persisted failure notification from 48h transport receipt custody. */
export function storedOperationDisposition(
  state: Readonly<OperationState>,
  submitted: boolean,
  hasParams: boolean,
  evidence: StorageReconcileState["state"],
): StoredOperationDisposition {
  if (state.feedbackDismissed) return "drop";
  const userInput = hasSettledFailureRecovery(state.method);
  const disposition = reconcilePersistedRecord(
    { forwarded: submitted, userInput },
    evidence,
  );
  if (disposition === "park") return "park";
  if (active(state)) {
    if (evidence === "unknown") return "park";
    if (evidence === "absent") return hasParams ? "park" : "drop";
    if (evidence === "orphan") return "drop";
    if (evidence === "current" || evidence === "settled") return "resume";
    return disposition === "recover" ? "resume" : "drop";
  }
  return disposition === "recover" && evidence === "refused"
    ? "publish"
    : "drop";
}

/** Feature-owned write-through choices restore payload and admission together. */
function hasChoiceCustody(
  method: string,
  params: unknown,
  presentation: RequestOptions["presentation"],
): boolean {
  return presentation === "feature-owned" &&
      (method === "permission.auto" ||
        requestMetadata.get(method)?.choiceCustody === true) ||
    isGuardedLayoutChoice(method, params);
}

function ownsChoiceAdmission(method: string): boolean {
  return [
    "prefs.set",
    "programs.auto",
    "execution.set",
    "projects.inactive",
    "projects.templates",
    "project.update",
    "permission.project.set",
  ].includes(method);
}

/** One long-lived sidecar owner. It never turns elapsed time into a result. */
export class RequestTracker {
  #clientID: string;
  get clientID(): string {
    return this.#clientID;
  }
  #pending = new Map<string, Pending>();
  #stored = new Set<Pending>();
  #storageChecks = new Set<{
    principal: string | undefined;
    probes: readonly StorageProbe[];
    apply: (lookup: StorageLookup) => void;
  }>();
  #storageChanged?: () => void;
  #listeners = new Set<() => void>();
  #operationListeners = new Set<
    (state: Readonly<OperationState>, result?: unknown) => void
  >();
  #window?: RequestWindow;
  #batch = 0;
  #connected = false;
  #stopped = false;
  #principal?: string;
  #controls = new Map<
    string,
    { control: RequestControl; principal?: string }
  >();
  constructor(readonly options: RequestTrackerOptions) {
    this.#principal = options.principal;
    const loaded = options.storage?.load();
    const saved = loaded && typeof loaded === "object"
      ? loaded as Partial<RememberedRequests>
      : undefined;
    this.#clientID = options.clientID ??
      (saved?.version === 1 && saved.server === (options.server ?? "")
        ? saved.clientID
        : undefined) ??
      randomID();
    // Validate persisted metadata independently; payloads are never restored.
    if (
      saved?.version === 1 && saved.server === (options.server ?? "") &&
      saved.clientID === this.clientID && Array.isArray(saved.operations)
    ) {
      for (const item of saved.operations) {
        try {
          const ref = requestRef(item.ref);
          if (
            ref.clientID !== this.clientID || typeof item.method !== "string" ||
            !Number.isSafeInteger(item.seq) || item.seq < 0 ||
            typeof item.phase !== "string" ||
            ![
              "sending",
              "queued",
              "running",
              "waiting",
              "reconciling",
              "succeeded",
              "failed",
              "released",
            ].includes(item.phase)
          ) continue;
          if (item.phase === "failed" || item.phase === "released") continue;
          if (
            !this.#hasReloadCustody(item.method, item.presentation) ||
            hasChoiceCustody(item.method, undefined, item.presentation)
          ) continue;
          const restored = this.#create({
            ref,
            method: item.method,
            owner: typeof item.owner === "string" ? item.owner : undefined,
            presentation: item.presentation === "delivery" ||
                item.presentation === "delivery-result"
              ? item.presentation
              : undefined,
            seq: item.seq,
            phase: "reconciling",
            connection: "reconnecting",
          });
          restored.principal = typeof item.principal === "string"
            ? item.principal
            : options.principal;
          if (options.reconcileStorage) this.#stored.add(restored);
        } catch (cause) {
          options.diagnostic?.(cause);
        }
      }
    }
  }
  #hasReloadCustody(
    method: string,
    presentation: OperationState["presentation"],
  ): boolean {
    // Reads belong to their consumer, leases to their connection, and passive
    // bookkeeping re-derives from live state. Only durable operations hand off
    // to a new document.
    return presentation !== "background" && !isBookkeepingRequest(method) &&
      !method.startsWith("bootstrap.") &&
      requestMetadata.get(method)?.reloadCustody !== "feature" &&
      (this.options.kind?.(method) ?? "mutation") === "mutation";
  }
  #save(changed: Pending): void {
    if (
      changed.state.presentation === "background" ||
      isBookkeepingRequest(changed.state.method)
    ) return;
    try {
      this.options.storage?.save({
        version: 1,
        server: this.options.server ?? "",
        clientID: this.clientID,
        operations: [...this.#pending.values()].filter((item) =>
          active(item.state) &&
          this.#hasReloadCustody(item.state.method, item.state.presentation) &&
          !item.choice && !hasChoiceCustody(
            item.state.method,
            item.params,
            item.state.presentation,
          )
        ).map(({ state, principal }) => ({
          principal,
          ref: { ...state.ref },
          method: state.method,
          owner: state.owner,
          presentation: state.presentation,
          seq: state.seq,
          phase: state.phase,
        })),
      });
    } catch (cause) {
      this.options.diagnostic?.(cause);
    }
  }
  /** Explicit tab reload custody only. The normal metadata store stays payload-free. */
  snapshot(): unknown {
    return {
      server: this.options.server ?? "",
      clientID: this.clientID,
      operations: [...this.#pending.values()].filter((item) =>
        shouldSnapshotOperation(item.state) &&
        this.#hasReloadCustody(item.state.method, item.state.presentation) &&
        !item.choice && !hasChoiceCustody(
          item.state.method,
          item.params,
          item.state.presentation,
        ) &&
        !requestMetadata.get(item.state.method)?.privatePayload
      ).map(({ state, params, principal, submitted }) => ({
        state,
        params,
        principal,
        submitted,
      })),
    };
  }
  restore(value: unknown): void {
    const checkpoint = value as {
      server: string;
      clientID: string;
      operations: Pick<
        Pending,
        "state" | "params" | "principal" | "submitted"
      >[];
    };
    if (checkpoint.server !== (this.options.server ?? "")) {
      throw new Error("Reload request custody belongs to another server");
    }
    // The tab checkpoint is self-contained even if the separate metadata write
    // was refused. Identity may be adopted only before this tracker has work.
    if (checkpoint.clientID !== this.clientID) {
      if (this.#pending.size || this.#connected) {
        throw new Error("Cannot replace active request custody");
      }
      this.#clientID = checkpoint.clientID;
    }
    for (
      const saved of checkpoint.operations
    ) {
      if (saved.state.ref.clientID !== this.clientID) {
        throw new Error("Reload request custody belongs to another tab");
      }
      if (
        !shouldSnapshotOperation(saved.state) ||
        !this.#hasReloadCustody(saved.state.method, saved.state.presentation)
      ) {
        continue;
      }
      if (
        hasChoiceCustody(
          saved.state.method,
          saved.params,
          saved.state.presentation,
        )
      ) continue;
      const item = this.#pending.get(saved.state.ref.key) ??
        this.#create({ ...saved.state, connection: "reconnecting" });
      item.state = { ...saved.state, connection: "reconnecting" };
      const parts = (saved.params as { parts?: unknown[] } | undefined)?.parts;
      const incomplete = Array.isArray(parts) && parts.some((part) => {
        const file = part as {
          kind?: string;
          source?: string;
          dataBase64?: unknown;
        } | null;
        return file?.kind === "file" && file.source === "upload" &&
          typeof file.dataBase64 !== "string";
      });
      item.params = incomplete ? undefined : saved.params;
      item.canonical = item.params === undefined
        ? undefined
        : canonicalRequest(item.params);
      item.principal = saved.principal;
      item.submitted = saved.submitted;
      if (this.options.reconcileStorage) this.#stored.add(item);
      if (saved.state.phase === "failed" && saved.state.error) {
        item.settled = true;
        item.reject(new RequestFailure(saved.state.error));
      }
    }
  }
  #publish(item: Pending, result?: unknown): void {
    for (const listener of this.#operationListeners) {
      try {
        listener(item.state, result);
      } catch (cause) {
        this.options.diagnostic?.(cause);
      }
    }
    this.#save(item);
    for (const listener of new Set([...item.listeners, ...this.#listeners])) {
      try {
        listener();
      } catch (cause) {
        this.options.diagnostic?.(cause);
      }
    }
  }
  #send(frame: RequestControl): void {
    if (
      frame.t === "request" && frame.ref.window !== "bootstrap" && !this.#window
    ) {
      // Availability callbacks may be reentrant during retirement. Only welcome
      // establishes socket admission; bootstrap HTTP owns its separate window.
      return;
    }
    if (
      this.#stopped ||
      !this.#connected && frame.t !== "request.resume" &&
        !this.options.available?.(frame)
    ) {
      if (!this.#stopped) this.#defer(frame);
      return;
    }
    if (frame.t === "request") {
      const item = this.#pending.get(frame.ref.key);
      if (item && item.principal !== this.#principal) return;
      if (item?.choice?.isCurrent?.() === false) {
        this.#pending.delete(frame.ref.key);
        this.#retireLocally(item);
        return;
      }
      if (item && !item.submitted) {
        // Only this dispatch boundary supplies admission authority. Composed
        // intents may have waited through any number of replacement welcomes.
        const window = item.state.method.startsWith("bootstrap.")
          ? "bootstrap"
          : this.#window?.id ?? "";
        item.state = { ...item.state, ref: { ...item.state.ref, window } };
        frame = { ...frame, ref: item.state.ref };
        if (!this.#bindChoiceAdmission(item, window)) return;
        item.submitted = true;
      }
    }
    try {
      this.options.send(frame);
    } catch (cause) {
      this.options.diagnostic?.(cause);
      this.disconnect();
      this.#defer(frame);
    }
  }
  #bindChoiceAdmission(item: Pending, window: string): boolean {
    try {
      item.choice?.dispatched({ window, principal: item.principal });
      return true;
    } catch (cause) {
      // An owner failing to keep the original authority must not dispatch.
      this.#retireLocally(
        item,
        cause instanceof Error ? cause : new Error(String(cause)),
      );
      return false;
    }
  }
  #retireLocally(item: Pending, cause = new RequestReleased()): void {
    item.state = { ...item.state, phase: "released" };
    if (!item.settled) {
      item.settled = true;
      item.reject(cause);
    }
    item.cleanup();
    item.params = undefined;
    item.canonical = undefined;
    this.#publish(item);
  }
  #rejectChoiceAuthority(item: Pending): void {
    this.#retireLocally(
      item,
      new RequestReleased("Request released: choice belongs to another user"),
    );
  }
  #defer(frame: RequestControl): void {
    if (frame.t !== "request.release" && frame.t !== "request.received") return;
    for (const item of frame.refs) {
      const ref = "ref" in item ? item.ref : item;
      if (!ref.window) continue;
      const control: RequestControl = frame.t === "request.release"
        ? { t: "request.release", refs: [ref] }
        : {
          t: "request.received",
          refs: [item as { ref: RequestRef; seq: number }],
        };
      this.#controls.set(
        `${frame.t}:${ref.clientID}:${ref.window}:${ref.key}`,
        {
          control,
          principal: this.#pending.get(ref.key)?.principal ?? this.#principal,
        },
      );
    }
  }
  #create(
    state: OperationState,
    params?: unknown,
    canonical?: string,
    track = true,
  ): Pending {
    let resolve!: (value: unknown) => void, reject!: (cause: Error) => void;
    const result = new Promise<unknown>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    // Restored/background operations have no current promise consumer.
    void result.catch(() => {});
    const item: Pending = {
      principal: this.#principal,
      state,
      params,
      canonical,
      resolve,
      reject,
      settled: false,
      submitted: state.phase !== "sending",
      snapshot: false,
      readRenewed: false,
      awaitingWindow: false,
      listeners: new Set(),
      cleanup() {},
      operation: undefined!,
    };
    item.operation = {
      get state() {
        return item.state;
      },
      result,
      subscribe: (listener) => {
        item.listeners.add(listener);
        return () => item.listeners.delete(listener);
      },
      retry: () => {
        if (active(item.state) && item.principal === this.#principal) {
          this.#send({
            t: "request.resume",
            items: [{ ref: item.state.ref, after: item.state.seq }],
          });
        }
      },
      release: () => {
        const lease = this.options.kind?.(item.state.method) === "lease" &&
          item.state.phase === "succeeded";
        if (!active(item.state) && !lease) return;
        if (item.submitted && item.principal === this.#principal) {
          this.#send({ t: "request.release", refs: [item.state.ref] });
        }
        if (
          item.submitted &&
          (this.options.kind?.(item.state.method) ?? "mutation") === "mutation"
        ) {
          item.cleanup();
          return;
        }
        this.#retireLocally(item);
      },
    };
    if (track) this.#pending.set(state.ref.key, item);
    return item;
  }
  failureFacts(
    method: string,
    params: unknown,
    options: Pick<RequestOptions, "owner" | "facts" | "origin" | "intent"> = {},
  ): import("@otk/protocol").FailureFacts {
    const routing = requestFailureFacts(method, params, this.options.sidecarId);
    const facts = {
      ...routing,
      ...options.facts,
      ...(options.intent?.origin ?? options.origin
        ? { origin: options.intent?.origin ?? options.origin }
        : {}),
    };
    const target = {
      ...routing.target,
      ...options.facts?.target,
    };
    const owned = {
      ...target,
      ...(!target.sessionID && isSessionID(options.owner)
        ? { sessionID: options.owner }
        : {}),
    };
    return { ...facts, target: this.#target(owned) };
  }
  #target(target: import("@otk/protocol").FailureTarget | undefined) {
    const serverLabel = typeof this.options.serverLabel === "function"
      ? this.options.serverLabel()
      : this.options.serverLabel;
    const label = target?.label ||
      (target?.sessionID && this.options.sessionTitle?.(target.sessionID)) ||
      (!target?.sessionID && !target?.directory ? serverLabel : undefined);
    return label ? { ...target, label } : target;
  }
  start<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
    options: RequestOptions = {},
  ): Operation<RpcResult<M>> {
    return this.capture(method, params, options) as Operation<RpcResult<M>>;
  }
  /** Shared transport-neutral capture boundary, also used by HTTP bootstrap. */
  capture(
    method: string,
    params: unknown,
    options: RequestOptions = {},
  ): Operation<unknown> {
    const intent = options.intent ?? this.intent();
    const choice = (hasChoiceCustody(method, params, options.presentation) ||
        options.presentation === "feature-owned" && ownsChoiceAdmission(method))
      ? options.choice
      : undefined;
    const admission = choice?.admission;
    const foreign = admission !== undefined &&
      admission.principal !== this.#principal;
    const prior = this.#pending.get(intent.key);
    const ref: RequestRef = {
      clientID: intent.clientID,
      key: intent.key,
      // A submitted operation retains its receipt authority across reconnects.
      // New work receives a window only when it is actually dispatched.
      window: prior?.state.ref.window ?? admission?.window ??
        (method.startsWith("bootstrap.") ? "bootstrap" : ""),
      id: randomID(),
      ...(options.intent?.origin ?? options.origin
        ? { origin: options.intent?.origin ?? options.origin }
        : {}),
    };
    const canonical = canonicalRequest(params);
    if (
      !foreign && prior && prior.principal === this.#principal &&
      prior.state.ref.clientID === ref.clientID &&
      prior.state.ref.window === ref.window && prior.state.method === method &&
      prior.canonical === canonical && prior.state.ref.origin === ref.origin
    ) return prior.operation;
    if (!foreign && prior) {
      const failure: PublicFailure = {
        code: "request.conflict",
        retry: "none",
        diagnosticID: randomID(),
        facts: this.failureFacts(method, params, options),
      };
      const result = Promise.reject(new RequestFailure(failure));
      void result.catch(() => {});
      return {
        state: {
          ref,
          method,
          phase: "failed",
          connection: "connected",
          seq: 0,
          error: failure,
        },
        result,
        subscribe: () => () => {},
        retry() {},
        release() {},
      };
    }
    if (this.#stopped) throw new Error("Request tracker stopped");
    const item = this.#create(
      {
        ref,
        method,
        owner: options.owner,
        presentation: options.presentation,
        facts: this.failureFacts(method, params, options),
        phase: "sending",
        connection: this.#connected ? "connected" : "reconnecting",
        seq: 0,
      },
      parseJson(canonical),
      canonical,
      !foreign,
    );
    if (foreign) {
      this.#rejectChoiceAuthority(item);
      return item.operation;
    }
    item.choice = choice;
    if (admission) {
      item.submitted = true;
      item.principal = admission.principal;
    }
    // Reservation precedes publication and transport, including synchronous receivers.
    const release = () => item.operation.release();
    options.signal?.addEventListener("abort", release, { once: true });
    item.cleanup = () => options.signal?.removeEventListener("abort", release);
    this.#save(item);
    if (options.signal?.aborted) item.operation.release();
    else if (admission) {
      if (this.#connected) item.operation.retry();
      // While disconnected, connect joins this same tracked operation.
    } else this.#send({ t: "request", ref, method, params: item.params });
    this.#publish(item);
    return item.operation;
  }
  #renewRead(item: Pending, window: RequestWindow): void {
    const previous = item.state.ref;
    this.#pending.delete(previous.key);
    item.state = {
      ...item.state,
      ref: { ...previous, id: randomID(), key: randomID(), window: window.id },
      seq: 0,
      phase: "sending",
      connection: "connected",
      progress: undefined,
      error: undefined,
    };
    item.snapshot = false;
    item.submitted = false;
    item.readRenewed = true;
    item.awaitingWindow = false;
    this.#pending.set(item.state.ref.key, item);
    this.#send({
      t: "request",
      ref: item.state.ref,
      method: item.state.method,
      params: item.params,
    });
    this.#publish(item);
  }
  connect(
    window: RequestWindow,
    resumebatch: number,
    principal: string | undefined = this.#principal,
  ): void {
    if (this.#stopped) return;
    if (!Number.isSafeInteger(resumebatch) || resumebatch < 1) {
      throw new TypeError("Invalid resume batch");
    }
    // Welcome establishes server-clock authority. Local wall time cannot expire
    // it; an authoritative expiry rejection retires the connection instead.
    this.#window = window;
    this.#batch = resumebatch;
    this.#connected = true;
    this.#principal = principal;
    for (const [key, queued] of [...this.#controls]) {
      if (queued.principal !== principal) continue;
      this.#controls.delete(key);
      this.#send(queued.control);
    }
    const renewed = new Set<Pending>();
    for (const item of [...this.#pending.values()]) {
      if (this.#stored.has(item)) continue;
      if (
        active(item.state) && item.principal === principal &&
        this.options.kind?.(item.state.method) === "read" &&
        item.params !== undefined && !item.readRenewed &&
        item.submitted && item.state.ref.window !== window.id
      ) {
        this.#renewRead(item, window);
        renewed.add(item);
        continue;
      }
      if (
        (item.state.ref.window === "" ||
          !item.submitted && active(item.state)) &&
        (item.principal === principal || item.principal === undefined)
      ) {
        item.principal = principal;
        item.state = {
          ...item.state,
          ref: { ...item.state.ref, window: window.id },
        };
      }
    }
    for (const item of this.#pending.values()) {
      if (this.#stored.has(item)) continue;
      if (active(item.state) && item.principal !== principal) {
        if (item.choice) this.#rejectChoiceAuthority(item);
        else {
          item.state = { ...item.state, connection: "authentication-required" };
          this.#publish(item);
        }
      }
    }
    const pending = [...this.#pending.values()].filter((item) =>
      active(item.state) && item.principal === principal &&
      !renewed.has(item) &&
      !this.#stored.has(item)
    );
    for (const item of pending) {
      item.state = {
        ...item.state,
        ref: { ...item.state.ref, id: randomID() },
        connection: "connected",
      };
      this.#publish(item);
    }
    for (let index = 0; index < pending.length; index += this.#batch) {
      this.#send({
        t: "request.resume",
        items: pending.slice(index, index + this.#batch).map(({ state }) => ({
          ref: state.ref,
          after: state.seq,
        })),
      });
    }
  }
  disconnect(authentication = false): void {
    this.#connected = false;
    // New captures belong to the next welcome, not the retired connection.
    this.#window = undefined;
    for (const item of this.#pending.values()) {
      if (active(item.state)) {
        item.state = {
          ...item.state,
          connection: authentication
            ? "authentication-required"
            : "reconnecting",
        };
        this.#publish(item);
      }
    }
  }
  #refuseAutoReplay(item: Pending): boolean {
    // Admission is pinned at #send before transport invocation. An offline
    // capture has never submitted input, so its first dispatch is not a replay.
    if (
      !item.submitted || !requestMetadata.get(item.state.method)?.noAutoReplay
    ) return false;
    if (!item.settled) {
      const error: PublicFailure = {
        code: "request.unconfirmed",
        retry: "none",
        diagnosticID: randomID(),
        facts: {
          ...item.state.facts,
          outcome: "unknown",
          reason: "The plugin action could not be confirmed after reconnect.",
        },
      };
      item.state = { ...item.state, phase: "failed", error };
      item.settled = true;
      item.reject(new RequestFailure(error));
      item.cleanup();
      item.params = undefined;
      item.canonical = undefined;
      this.#publish(item);
    }
    return true;
  }
  receive(event: RequestEvent): void {
    if (this.#stopped) return;
    const item = this.#pending.get(event.ref.key);
    if (
      !item || item.state.ref.clientID !== event.ref.clientID ||
      item.principal !== this.#principal ||
      item.state.ref.window !== event.ref.window ||
      item.state.phase === "released"
    ) return;
    const contextual = (error: PublicFailure): PublicFailure => ({
      ...error,
      facts: {
        ...item.state.facts,
        ...(error.code === "request.expired"
          ? REQUEST_WINDOW_EXPIRED_FACTS
          : {}),
        ...error.facts,
        ...(item.state.ref.origin ? { origin: item.state.ref.origin } : {}),
        target: this.#target({
          ...item.state.facts?.target,
          ...error.facts?.target,
        }),
      },
    });
    this.#connected = true;
    item.state = { ...item.state, connection: "connected" };
    if (event.t === "request.accepted") {
      item.submitted = true;
      if (item.settled || event.seq < item.state.seq) return;
      item.snapshot = event.replayed;
      item.state = {
        ...item.state,
        seq: event.seq,
        phase: item.state.phase === "sending" ? "queued" : item.state.phase,
      };
    } else if (event.t === "request.rejected") {
      if (item.settled) return;
      if (
        event.error.code === "request.expired" &&
        this.options.kind?.(item.state.method) === "read" &&
        item.params !== undefined && !item.readRenewed
      ) {
        if (
          this.#window && this.#window.id !== item.state.ref.window
        ) {
          this.#renewRead(item, this.#window);
          return;
        }
        if (this.options.renewWindow && !item.awaitingWindow) {
          item.awaitingWindow = true;
          item.state = { ...item.state, phase: "reconciling" };
          this.#publish(item);
          this.options.renewWindow();
          return;
        }
      }
      if (event.error.code === "request.receipt-reset") {
        item.state = {
          ...item.state,
          phase: "waiting",
          progress: { phase: "waiting", code: "input-required" },
        };
        this.#publish(item);
        return;
      }
      if (
        event.error.code === "request.input-required" &&
        event.error.retry === "same-intent"
      ) {
        if (this.#refuseAutoReplay(item)) return;
        item.state = {
          ...item.state,
          phase: "waiting",
          progress: { phase: "waiting", code: "input-required" },
        };
        if (item.params !== undefined) {
          this.#send({
            t: "request",
            ref: item.state.ref,
            method: item.state.method,
            params: item.params,
          });
        }
        this.#publish(item);
        return;
      }
      const error = contextual(event.error);
      item.state = { ...item.state, phase: "failed", error };
      item.settled = true;
      item.reject(new RequestFailure(error));
      item.cleanup();
    } else {
      if (
        event.seq < item.state.seq ||
        event.seq === item.state.seq && !item.snapshot
      ) return;
      if (event.seq > item.state.seq + 1 && !item.snapshot) {
        item.operation.retry();
        return;
      }
      item.snapshot = false;
      item.state = { ...item.state, seq: event.seq };
      if (event.t === "request.progress") {
        if (
          event.progress.code === "input-required" &&
          this.#refuseAutoReplay(item)
        ) return;
        item.state = {
          ...item.state,
          phase: event.progress.phase,
          progress: event.progress,
        };
        if (
          event.progress.code === "input-required" && item.params !== undefined
        ) {
          this.#send({
            t: "request",
            ref: item.state.ref,
            method: item.state.method,
            params: item.params,
          });
        }
      } else {
        item.state = {
          ...item.state,
          phase: event.outcome.ok ? "succeeded" : "failed",
          ...(event.outcome.ok
            ? {}
            : { error: contextual(event.outcome.error) }),
        };
        if (!item.settled) {
          item.settled = true;
          if (event.outcome.ok) item.resolve(event.outcome.result);
          else item.reject(new RequestFailure(item.state.error!));
        }
        item.cleanup();
        item.params = undefined;
        item.canonical = undefined;
        this.#send({
          t: "request.received",
          refs: [{ ref: item.state.ref, seq: event.seq }],
        });
      }
    }
    this.#publish(
      item,
      event.t === "request.result" && event.outcome.ok
        ? event.outcome.result
        : undefined,
    );
    if (
      item.state.phase === "succeeded" ||
      item.state.phase === "failed" &&
        (item.state.presentation === "background" ||
          isBookkeepingRequest(item.state.method))
    ) this.#pending.delete(event.ref.key);
  }
  operations(owner?: string): Operation<unknown>[] {
    return [...this.#pending.values()].filter((item) =>
      !this.#stored.has(item) &&
      (owner === undefined || item.state.owner === owner)
    ).map((item) => item.operation);
  }
  /** Late-mounted journals join the same generation-bound pass as requests. */
  stageStorage(
    probes: readonly StorageProbe[],
    apply: (lookup: StorageLookup) => void,
  ): boolean {
    if (!this.options.reconcileStorage || !probes.length) return false;
    this.#storageChecks.add({ principal: this.#principal, probes, apply });
    this.#storageChanged?.();
    return true;
  }
  storageOwner(sidecar: string, changed?: () => void): PersistedOwner {
    this.#storageChanged = changed;
    return {
      records: () =>
        [
          [...this.#stored].filter((item) => item.principal === this.#principal)
            .map((item) => ({ sidecar, probe: storedRequestProbe(item) })),
          [...this.#storageChecks].filter(({ principal }) =>
            principal === this.#principal
          )
            .flatMap(({ probes }) =>
              probes.map((probe) => ({ sidecar, probe }))
            ),
        ].flat(),
      reconcile: (lookup) => {
        this.#reconcileStored(lookup);
        if (!this.#connected) return;
        for (const check of this.#storageChecks) {
          if (
            check.principal !== this.#principal ||
            check.probes.some((probe) => lookup(probe).state === "unavailable")
          ) continue;
          this.#storageChecks.delete(check);
          check.apply(lookup);
        }
      },
    };
  }
  #reconcileStored(lookup: StorageLookup): void {
    if (!this.#connected) return;
    for (const item of [...this.#stored]) {
      if (item.principal !== this.#principal) continue;
      const evidence = lookup(storedRequestProbe(item)).state;
      const decision = storedOperationDisposition(
        item.state,
        item.submitted,
        item.params !== undefined,
        evidence,
      );
      if (decision === "park") continue;
      this.#stored.delete(item);
      if (decision === "drop") {
        item.operation.release();
        this.#pending.delete(item.state.ref.key);
        this.#save(item);
      } else {
        item.state = { ...item.state, connection: "connected" };
        this.#publish(item);
        if (decision === "resume") item.operation.retry();
      }
    }
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  observeOperations(
    listener: (state: Readonly<OperationState>, result?: unknown) => void,
  ): () => void {
    this.#operationListeners.add(listener);
    return () => this.#operationListeners.delete(listener);
  }
  dismissFeedback(state: Readonly<OperationState>): void {
    const item = this.#pending.get(state.ref.key);
    if (
      state.phase !== "failed" || !state.error ||
      item?.state.error !== state.error ||
      item.state.phase !== "failed" || item.state.feedbackDismissed
    ) return;
    item.state = { ...item.state, feedbackDismissed: true };
    this.#stored.delete(item);
    this.#pending.delete(state.ref.key);
    this.#publish(item);
  }
  forgetFailures(owner: string, method: string): void {
    for (const [key, item] of this.#pending) {
      if (
        item.state.owner === owner && item.state.method === method &&
        item.state.phase === "failed"
      ) this.#pending.delete(key);
    }
  }
  /** Match streamed delivery against dispatched authority, never a captured seed. */
  matches(intent: ClientIntent, ref: IntentIdentity): boolean {
    const current = this.#pending.get(intent.key)?.state.ref;
    return !!current && ref.key === intent.key &&
      ref.clientID === intent.clientID && ref.clientID === current.clientID &&
      ref.window === current.window;
  }
  intent(): ClientIntent {
    return {
      clientID: this.clientID,
      key: randomID(),
    };
  }
  connectionFor(key: string, connection: OperationState["connection"]): void {
    const item = this.#pending.get(key);
    if (item && active(item.state)) {
      item.state = { ...item.state, connection };
      this.#publish(item);
    }
  }
  authenticationRequired(): void {
    this.#connected = false;
    for (const item of this.#pending.values()) {
      if (active(item.state)) {
        this.connectionFor(item.state.ref.key, "authentication-required");
      }
    }
  }
  clientOutdated(): void {
    this.#connected = false;
    for (const item of this.#pending.values()) {
      if (active(item.state)) {
        this.connectionFor(item.state.ref.key, "client-outdated");
      }
    }
  }
  stop(): void {
    this.disconnect();
    this.#stopped = true;
    for (const item of this.#pending.values()) item.cleanup();
  }
}

function storedRequestProbe(item: Pending): StorageProbe {
  const { ref, method } = item.state;
  return {
    kind: "intent",
    method,
    intent: {
      clientID: ref.clientID,
      key: ref.key,
      window: ref.window || undefined,
      origin: ref.origin,
    },
  };
}

/** Child keys are allocated once and remain bound to their captured group. */
export class IntentGroup {
  #steps = new Map<string, ClientIntent>();
  constructor(readonly identity: ClientIntent) {}
  step(name: string): ClientIntent {
    let step = this.#steps.get(name);
    if (!step) {
      step = {
        clientID: this.identity.clientID,
        key: randomID(),
        ...(this.identity.origin ? { origin: this.identity.origin } : {}),
      };
      this.#steps.set(name, step);
    }
    return step;
  }
  options(name: string, owner?: string): RequestOptions {
    return { intent: this.step(name), owner };
  }
}

/** Reserve a composed intent before any preparation or deferred UI publication. */
export class IntentGroups {
  #pending = new Map<string, Promise<unknown>>();
  constructor(readonly identity: () => ClientIntent) {}
  run<T>(key: string, action: (group: IntentGroup) => Promise<T>): Promise<T> {
    const prior = this.#pending.get(key);
    if (prior) return prior as Promise<T>;
    const deferred = Promise.withResolvers<T>();
    this.#pending.set(key, deferred.promise);
    void deferred.promise.catch(() => {});
    const group = new IntentGroup(this.identity());
    const finish = () => {
      if (this.#pending.get(key) === deferred.promise) {
        this.#pending.delete(key);
      }
    };
    try {
      void action(group).then((result) => {
        finish();
        deferred.resolve(result);
      }, (cause) => {
        finish();
        deferred.reject(cause);
      });
    } catch (cause) {
      finish();
      deferred.reject(cause);
    }
    return deferred.promise;
  }
}

export interface FormIntentState<T> {
  readonly pending: boolean;
  readonly key?: string;
  readonly captured?: T;
  readonly feedback?: Feedback;
}
export interface FormIntent<T, R> {
  readonly state: FormIntentState<T>;
  subscribe(listener: () => void): () => void;
  submit(value: T, run: (captured: T) => Promise<R>): Promise<R>;
}

/** Form capture and duplicate admission are independent of native fields or view lifetime. */
export function createFormIntent<T, R>(options: {
  capture(value: T): T;
  presenter: FailurePresenter;
  diagnostic?(id: string, cause: unknown): void;
}): FormIntent<T, R> {
  let state: FormIntentState<T> = { pending: false },
    active: Promise<R> | undefined;
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (cause) {
        try {
          options.diagnostic?.(randomID(), cause);
        } catch { /* Observer diagnostics cannot change the intent outcome. */ }
      }
    }
  };
  return {
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    submit(value, run) {
      if (state.pending) return active!;
      const deferred = Promise.withResolvers<R>();
      active = deferred.promise;
      void active.catch(() => {});
      state = { pending: true, key: randomID() };
      let captured: T;
      const fail = (cause: unknown) => {
        state = {
          ...state,
          pending: false,
          feedback: failureFeedback(
            cause,
            options.presenter,
            options.diagnostic,
          ),
        };
        active = undefined;
        publish();
        deferred.reject(cause);
      };
      try {
        captured = options.capture(value);
      } catch (cause) {
        fail(cause);
        return deferred.promise;
      }
      state = { ...state, captured };
      publish();
      void Promise.resolve().then(() => run(captured)).then((result) => {
        state = { ...state, pending: false, feedback: undefined };
        active = undefined;
        publish();
        deferred.resolve(result);
      }, fail);
      return deferred.promise;
    },
  };
}
