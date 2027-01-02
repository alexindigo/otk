// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { HarnessError } from "@otk/harness";
import {
  ACTIVITY_PAGE_SIZE,
  isCancellation,
  isSessionID,
  OperationFailure,
} from "@otk/protocol";
import {
  allowOnceOption,
  type ApprovalDecision,
  type ApprovalSnapshot,
  canAutoApprove,
  type CreatedSessionApproval,
  type HarnessState,
  type IndexEntry,
  type OperationContext,
  type PermissionActivityPage,
  permissionActivityReply,
  type PermissionPreview,
  type PermissionReply,
  type PermissionRequest,
  type PermissionsCapability,
  type ProjectEditTarget,
  type PublicFailure,
  type ServerFrame,
  type ViewLease,
} from "@otk/protocol";
import {
  DEFAULT_PERMISSION_ACTIVITY_KEEP_LATEST,
  DEFAULT_PERMISSION_ACTIVITY_MAX_AGE_MS,
  DEFAULT_PERMISSION_ACTIVITY_MIN_COUNT_AGE_MS,
  DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH,
  type PermissionJournalState,
  type PermissionStore,
  type StoreWrite,
} from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";
import type { InstanceRegistry } from "../instances.ts";
import {
  assertSessionOwned,
  type SessionAdmission,
} from "../index/ownership.ts";
import { object, sessionID, text } from "../ws/params.ts";
import {
  localWrite,
  metadataReceipt,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import { projectPath } from "./project-scan.ts";
import { provenReportedPermissions } from "../reports/reads.ts";

const policyReceipt = metadataReceipt(
  "approval-policy",
  function parsePolicy(value) {
    const snapshot = object(value);
    if (
      !Array.isArray(snapshot.enabled) ||
      !snapshot.enabled.every(isSessionID) ||
      !Number.isSafeInteger(snapshot.revision) || Number(snapshot.revision) < 0
    ) throw new TypeError("Invalid approval policy receipt");
    return {
      enabled: [...snapshot.enabled] as string[],
      revision: Number(snapshot.revision),
    };
  },
);

const projectReceipt = metadataReceipt(
  "approval-project-policy",
  function parseProjectPolicy(value) {
    const { enabled } = object(value);
    if (typeof enabled !== "boolean") {
      throw new TypeError("Invalid project approval policy receipt");
    }
    return { enabled };
  },
);

function writeSessionChoice(
  store: PermissionStore,
  input: {
    sessionID: string;
    enabled: boolean | null;
    root?: boolean;
    deleted: boolean;
  },
  tx: StoreWrite,
): boolean {
  const previous = store.sessionPolicy(input.sessionID);
  if (input.enabled === true && (input.deleted || input.root !== true)) {
    throw new HarnessError("permission", "Session is no longer available");
  }
  const root = input.root ?? (previous !== undefined);
  // Legacy callers can clear a helper's stale row, but not set one.
  const choice = input.enabled === false && (input.deleted || !root)
    ? null
    : input.enabled;
  store.setAuto(input.sessionID, choice, tx);
  return previous !== (choice ?? undefined);
}

/** The creation transaction already proved root placement. A prior live choice wins. */
export function applyInitialSessionAuto(
  store: PermissionStore,
  owner: SessionAdmission | undefined,
  sessionID: string,
  choice: boolean,
  tx: StoreWrite,
): void {
  if (owner) assertSessionOwned(owner, sessionID);
  if (store.sessionPolicy(sessionID) === undefined) {
    writeSessionChoice(store, {
      sessionID,
      enabled: choice,
      root: true,
      deleted: false,
    }, tx);
  }
}

export function createdSessionApproval(
  store: PermissionStore,
  instance: string,
  session: { id: string; projectID: string },
): CreatedSessionApproval {
  const selected = store.sessionPolicy(session.id) ?? null;
  const projectEnabled = projectChoice(
    session.projectID,
    (projectID) => store.projectChoice(instance, projectID),
  ) ?? null;
  return {
    selected,
    effective: selected ?? projectEnabled ?? false,
    projectEnabled,
  };
}

function writeProjectChoice(
  store: PermissionStore,
  input: {
    instance: string;
    projectID: string;
    enabled: boolean;
    expected: boolean;
  },
  tx: StoreWrite,
): { enabled: boolean } {
  if (store.projectPolicy(input.instance, input.projectID) !== input.expected) {
    throw new HarnessError(
      "project.conflict",
      "The project approval setting changed elsewhere",
    );
  }
  store.setProject(input.instance, input.projectID, input.enabled, tx);
  return { enabled: input.enabled };
}

/** Stable journal owner identity for one custody-backed manual permission reply. */
export function manualReplyOwner(key: OperationContext["key"]): string {
  return JSON.stringify([
    "permission-reply",
    key.clientID,
    key.key,
    key.window,
    key.origin ?? null,
  ]);
}

function autoRecoveryFailure(
  code:
    | "permission.interrupted"
    | "permission.superseded-manual"
    | "permission.unconfirmed-retry"
    | "permission.unconfirmed-policy-off"
    | "permission.still-pending",
  targetLabel: string | undefined,
): { error: string; failure: string } {
  const messages = {
    "permission.interrupted": [
      "The previous OTK process stopped before confirming this automatic reply.",
      "OTK re-checked the pending permission after restart.",
    ],
    "permission.superseded-manual": [
      "The previous automatic reply was not confirmed and was superseded by a manual reply.",
      "The manual reply was sent instead.",
    ],
    "permission.unconfirmed-retry": [
      "The previous automatic reply had an unknown outcome and the permission remained pending.",
      "OTK re-checked the pending permission and sent a fresh automatic reply.",
    ],
    "permission.unconfirmed-policy-off": [
      "The previous automatic reply had an unknown outcome and automatic approval was turned off.",
      "Choose your response manually.",
    ],
    "permission.still-pending": [
      "The permission remained pending after automatic reply recovery attempts.",
      "Review this request and choose your response manually.",
    ],
  };
  const [reason, recovery] = messages[code];
  return {
    error: reason,
    failure: JSON.stringify(
      {
        code,
        retry: "new-intent",
        diagnosticID: crypto.randomUUID(),
        facts: {
          action: "permission.reply",
          actionLabel: "Automatic permission reply",
          target: { label: targetLabel },
          reason,
          recovery,
        },
      } satisfies PublicFailure,
    ),
  };
}

/** Public failure persisted when custody recovery proves a manual permission reply remains pending. */
export function manualUnsettledFailure(
  targetLabel: string | undefined,
): { error: string; failure: string } {
  const reason =
    "The permission is still pending after the interrupted response.";
  const recovery = "Choose your response again.";
  return {
    error: reason,
    failure: JSON.stringify(
      {
        code: "permission.still-pending",
        retry: "new-intent",
        diagnosticID: crypto.randomUUID(),
        facts: {
          action: "permission.reply",
          actionLabel: "Permission reply",
          target: { label: targetLabel },
          reason,
          recovery,
        },
      } satisfies PublicFailure,
    ),
  };
}

export type AutoScanAction = "skip" | "fallback" | "dispatch";

export const MAX_AUTO_UNKNOWN_RESENDS = 2;
export const MAX_AUTO_UNKNOWN_PROBES = 3;

export function unknownAutoReconcileDelayMs(attempt: number): number {
  const step = Math.max(1, Math.trunc(attempt));
  return 250 * 4 ** (step - 1);
}

export type UnknownAutoReconcileDecision =
  | "confirm"
  | "resend"
  | "retire-policy-off"
  | "fallback-no-allow-once"
  | "fallback-exhausted";

export function decideUnknownAutoReconcile(input: {
  offered: boolean;
  ruleEnabled: boolean;
  hasAllowOnce: boolean;
  resendsUsed: number;
  maxResends?: number;
}): UnknownAutoReconcileDecision {
  if (!input.offered) return "confirm";
  if (!input.ruleEnabled) return "retire-policy-off";
  if (!input.hasAllowOnce) return "fallback-no-allow-once";
  if (input.resendsUsed >= (input.maxResends ?? MAX_AUTO_UNKNOWN_RESENDS)) {
    return "fallback-exhausted";
  }
  return "resend";
}

/** Accelerate the native probe only; index absence is never settlement proof. */
export function isPlausiblePermissionRemoval(
  entry: IndexEntry | undefined,
  requestID: string,
): boolean {
  const pending = entry?.activity?.permissions;
  return !!entry && !entry.deleted &&
    entry.activityAuthority === "current" &&
    !!pending?.fresh &&
    entry.attention.permissions === pending.keys.length &&
    !pending.keys.includes(requestID);
}

/** Keep root asks when a descendant's refused reply needs reconciliation. */
export function refusedMissingQuerySessions(
  root: string,
  refused: Iterable<{ readonly sessionID: string }>,
): string[] {
  const sessions = new Set<string>([root]);
  for (const item of refused) sessions.add(item.sessionID);
  return [...sessions];
}

/** Unanswerable non-in-flight asks return to manual attention, never disappear. */
export function decideAutoScanAction(input: {
  ruleEnabled: boolean;
  hasAllowOnce: boolean;
  journal: PermissionJournalState;
  inFlight: boolean;
  attempted: boolean;
  reconciling?: boolean;
}): AutoScanAction {
  if (!input.ruleEnabled) return "skip";
  if (input.journal === "confirmed" || input.inFlight || input.reconciling) {
    return "skip";
  }
  if (input.journal === "started" || !input.hasAllowOnce) return "fallback";
  if (input.attempted) return "skip";
  return "dispatch";
}

export function beginApprovalActivity(
  store: PermissionStore,
  {
    activity,
    ancestors,
    recovering,
    bootWatermark = 0,
    targetLabel,
    retireAutoID,
  }: {
    activity: Parameters<PermissionStore["start"]>[0];
    ancestors: string[];
    recovering?: true;
    bootWatermark?: number;
    targetLabel?: string;
    retireAutoID?: number;
  },
): { state: "started"; id: number } | { state: "confirmed" | "unconfirmed" } {
  const { session, requestID, source, owner, reply } = activity;
  return store.db.write((tx) => {
    if (store.confirmed(session, requestID)) {
      return { state: "confirmed" as const };
    }
    if (recovering && source === "manual" && owner !== undefined) {
      const id = store.manualStart(session, requestID, owner, reply);
      if (id !== undefined) return { state: "started" as const, id };
    }
    if (store.unconfirmedManual(session, requestID)) {
      return { state: "unconfirmed" as const };
    }
    if (store.unconfirmed(session, requestID)) {
      if (source === "manual") {
        store.retireAutoStarts(
          session,
          requestID,
          autoRecoveryFailure("permission.superseded-manual", targetLabel),
          tx,
        );
      } else {
        if (retireAutoID !== undefined) {
          store.retireAutoStartByID(
            retireAutoID,
            session,
            requestID,
            autoRecoveryFailure("permission.unconfirmed-retry", targetLabel),
            tx,
          );
        }
        if (bootWatermark > 0 && store.unconfirmed(session, requestID)) {
          const state = store.states(
            [{ session, requestID }],
            bootWatermark,
          )[JSON.stringify([session, requestID])];
          if (state === "orphaned-auto") {
            store.retireAutoStarts(session, requestID, {
              ...autoRecoveryFailure("permission.interrupted", targetLabel),
              maxID: bootWatermark,
            }, tx);
          }
        }
      }
      if (store.unconfirmed(session, requestID)) {
        return { state: "unconfirmed" as const };
      }
    }
    return {
      state: "started" as const,
      id: store.start(activity, ancestors, tx),
    };
  });
}

const defaultDecision: ApprovalDecision = { scope: "default", enabled: false };
const projectKey = (id?: string): id is string => !!id && id !== "global";
function projectChoice(
  id: string | undefined,
  read: (projectID: string) => boolean | undefined,
): boolean | undefined {
  return projectKey(id) ? read(id) : undefined;
}

const unresolvedPreview: PermissionPreview = {
  ready: false,
  effective: false,
  projectEnabled: null,
  unresolved: "The native project is not available.",
};

/** These owner checks prove this reply has not reached the native backend,
 * even when the generic native registration has already set its fence. */
function rejectedReply(message: string, operation?: OperationContext): Error {
  const cause = new HarnessError("permission", message);
  return operation
    ? new OperationFailure("rejected", cause.code, cause)
    : cause;
}

function unconfirmedReply(): OperationFailure {
  return new OperationFailure(
    "unknown",
    "permission.unconfirmed",
    new Error("A previous reply has no confirmed outcome"),
  );
}

function definitiveRejection(error: unknown): error is OperationFailure {
  if (
    !(error instanceof OperationFailure) || error.outcome !== "rejected" ||
    error.code === "permission.policy-off" || error.code === "session.busy" ||
    isCancellation(error.cause)
  ) return false;
  const status = error.facts?.status;
  return status !== 408 && status !== 425 && status !== 429 &&
    (status === undefined || status < 500);
}

/** Stable signature used to suppress identical per-socket approvals frames. */
export function approvalsPayloadSignature(approvals: ApprovalSnapshot): string {
  return JSON.stringify(approvals);
}

/** Decide whether late-admitted index rows include entries not yet published in this socket's approvals snapshot. */
export function hasUnpublishedApprovalEntries(
  current: ReadonlySet<string>,
  published: ReadonlySet<string>,
  rows?: readonly string[],
): boolean {
  const candidates = rows ?? current;
  for (const id of candidates) {
    if (current.has(id) && !published.has(id)) return true;
  }
  return false;
}

export interface PermissionRetentionOptions {
  readonly maxAgeMs?: number;
  readonly keepLatest?: number;
  readonly minAgeForCountPruneMs?: number;
  readonly batchSize?: number;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly yieldMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

interface UnknownReconcileEntry {
  readonly sessionID: string;
  readonly requestID: string;
  readonly activityID: number;
  resendsUsed: number;
  probeAttempts: number;
  nextAt: number;
  running: boolean;
  accelerated: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface PermissionNativeOwner {
  capability: PermissionsCapability;
  ready: boolean;
  epoch: number;
}

export class PermissionFeature implements FrameSource {
  // Standalone feature consumers supply an already-usable capability. Application
  // composition supplies the initial connecting state before starting the native.
  #owners = new Map<
    string,
    PermissionNativeOwner
  >();
  #default: string;
  #unavailable = new Map<string, {
    attempts: number;
    retryAt: number;
    sessionID: string;
    requestID: string;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  connection(state: HarnessState): void {
    if (!this.instances) this.instanceConnection(this.#default, state);
  }
  instanceConnection(instance: string, state: HarnessState): void {
    const owner = this.#owners.get(instance), ready = state === "connected";
    if (this.#closed || !owner || ready === owner.ready) return;
    owner.ready = ready;
    owner.epoch++;
    this.#publishPolicy();
    if (!ready) return;
    // Readiness resumes undispatched retries and authoritative reconciliation,
    // never bypassing their existing suppression, journal or backoff authority.
    this.#resumeRetries(instance);
    this.#resumeReconciliations(instance);
    this.#scanPolicies(instance);
  }
  #inView(id: string, view: ViewLease): boolean {
    if (
      id === view.selected || view.crumbs.includes(id) || view.rows.includes(id)
    ) return true;
    const directory = view.directory ??
      (view.selected && this.index.getMetadata(view.selected)?.directory);
    return !!directory && this.index.getMetadata(id)?.directory === directory;
  }
  #scoped(
    snapshot: ApprovalSnapshot,
    view?: ViewLease,
    entries?: ReadonlySet<string>,
  ): ApprovalSnapshot {
    if (!view) return snapshot;
    const ids = entries ??
      new Set(
        this.index.snapshotEntries().map((row) => row.id).filter((id) =>
          this.#inView(id, view)
        ),
      );
    const decisions: Record<string, ApprovalDecision> = {};
    const projectFallbacks: Record<string, boolean> = {};
    for (const id of ids) {
      const decision = this.decision(id);
      if (decision.scope !== "default") decisions[id] = decision;
      if (
        this.index.hierarchy.identity(id) &&
        !this.index.getMetadata(id)?.deleted
      ) {
        projectFallbacks[id] = this.#resolveDecision(id, false).enabled;
      }
    }
    if (view.selected) {
      decisions[view.selected] = this.decision(view.selected);
      projectFallbacks[view.selected] =
        this.#resolveDecision(view.selected, false).enabled;
    }
    return {
      ...snapshot,
      enabled: snapshot.enabled.filter((id) => ids.has(id)),
      decisions,
      projectFallbacks,
    };
  }
  open(
    view: () => ViewLease,
    _id: string,
    entries: () => ReadonlySet<string>,
  ): FrameSource {
    const listeners = new Set<(frame: ServerFrame) => void>();
    let publishedEntries = new Set<string>();
    let publishedSelected: string | undefined;
    let lastSignature: string | undefined;
    const capture = (
      currentEntries: ReadonlySet<string>,
      selected?: string,
    ) => {
      publishedEntries = new Set(currentEntries);
      publishedSelected = selected;
    };
    const emitCurrent = () => {
      if (!listeners.size) return;
      const currentView = view();
      const currentEntries = entries();
      const scoped = this.#scoped(this.get(), currentView, currentEntries);
      capture(currentEntries, currentView.selected);
      const signature = approvalsPayloadSignature(scoped);
      if (signature === lastSignature) return;
      lastSignature = signature;
      const frame: ServerFrame = {
        t: "approvals",
        approvals: scoped,
      };
      for (const listener of [...listeners]) listener(frame);
    };
    return {
      snapshot: () => {
        const currentView = view();
        const currentEntries = entries();
        capture(currentEntries, currentView.selected);
        const scoped = this.#scoped(this.get(), currentView, currentEntries);
        lastSignature = approvalsPayloadSignature(scoped);
        return {
          t: "approvals",
          approvals: scoped,
        };
      },
      entriesChanged: (rows) => {
        const currentEntries = entries();
        const currentSelected = view().selected;
        if (
          hasUnpublishedApprovalEntries(
            currentEntries,
            publishedEntries,
            rows,
          ) ||
          currentSelected !== publishedSelected
        ) {
          emitCurrent();
        }
      },
      viewChanged: () => {
        const currentEntries = entries();
        const currentSelected = view().selected;
        if (
          currentSelected !== publishedSelected ||
          hasUnpublishedApprovalEntries(currentEntries, publishedEntries)
        ) {
          emitCurrent();
        }
      },
      listen: (listener) => {
        listeners.add(listener);
        const stop = this.listen((frame) => {
          if (frame.t === "approvals") {
            const currentView = view();
            const currentEntries = entries();
            capture(currentEntries, currentView.selected);
            const scoped = this.#scoped(
              frame.approvals,
              currentView,
              currentEntries,
            );
            const signature = approvalsPayloadSignature(scoped);
            if (signature === lastSignature) return;
            lastSignature = signature;
            listener({
              ...frame,
              approvals: scoped,
            });
          } else if (frame.t === "approval.activity") {
            const sessions = frame.sessions.filter((id) => entries().has(id));
            if (sessions.length) listener({ ...frame, sessions });
          }
        });
        return () => {
          listeners.delete(listener);
          stop();
        };
      },
    };
  }
  #listeners = new Set<(frame: ServerFrame) => void>();
  #flights = new Map<string, { sessionID: string; requestID: string }>();
  // Request identity, not a mutable payload or index publication, owns dispatch.
  #attempted = new Set<string>();
  #reconciling = new Map<string, UnknownReconcileEntry>();
  #generation = 0;
  #scans = new Map<string, { again: boolean }>();
  #policies: ReturnType<PermissionStore["policies"]>;
  #asking = new Set<string>();
  #dirty = new Set<string>();
  #bootActivityWatermark: number;
  #journal = new Map<string, PermissionJournalState>();
  #pending = new Map<
    string,
    Map<string, { sessionID: string; requestID: string }>
  >();
  #manualFallback = new Map<string, Set<string>>();
  #closed = false;
  #retentionTimer: ReturnType<typeof setTimeout> | undefined;
  #scheduled = false;
  #revision = 0;
  #projectRevision = 0;
  #policyScheduled = false;
  #controller = new AbortController();
  #requestIdentity = crypto.randomUUID();
  #stops: (() => void)[];
  constructor(
    readonly store: PermissionStore,
    readonly index: IndexStore,
    capability: PermissionsCapability | undefined,
    readonly instances?: InstanceRegistry,
  ) {
    this.#bootActivityWatermark = store.latestActivityID();
    this.#default = instances?.default.descriptor.id ?? "host";
    let stopAdding: (() => void) | undefined;
    let stopRemoving: (() => void) | undefined;
    if (instances) {
      const add = (runtime: import("../instances.ts").InstanceRuntime) => {
        const capability = runtime.harness.capabilities.permissions;
        if (capability) {
          this.#owners.set(runtime.descriptor.id, {
            capability,
            ready: false,
            epoch: 0,
          });
        }
      };
      for (const runtime of instances.values()) add(runtime);
      stopAdding = instances.onAdd(add);
      stopRemoving = instances.onRemove((runtime) =>
        this.#remove(runtime.descriptor.id)
      );
    } else if (capability) {
      this.#owners.set(this.#default, { capability, ready: true, epoch: 0 });
    }
    this.#policies = store.policies();
    const observe = (entry: IndexEntry) => {
      if (!entry.deleted && entry.attention.permissions) {
        this.#asking.add(entry.id);
      } else this.#asking.delete(entry.id);
      const pending = entry.activity?.permissions;
      if (pending?.fresh && entry.activityAuthority !== "stale") {
        for (const id of this.#manualFallback.get(entry.id) ?? []) {
          if (!pending.keys.includes(id)) this.#clearFallback(entry.id, id);
        }
      }
      for (const [key, rec] of [...this.#reconciling]) {
        if (
          rec.sessionID === entry.id && !rec.running && !rec.accelerated &&
          rec.probeAttempts === 0 && !this.#flights.has(key) &&
          isPlausiblePermissionRemoval(entry, rec.requestID)
        ) {
          rec.accelerated = true;
          clearTimeout(rec.timer);
          rec.timer = undefined;
          rec.nextAt = 0;
          void this.#runUnknownReconcile(key);
        }
      }
    };
    for (const entry of index.snapshotEntries()) observe(entry);
    this.#stops = [
      ...(stopAdding ? [stopAdding] : []),
      ...(stopRemoving ? [stopRemoving] : []),
      index.observe((entry, previous, delta) => {
        const topology = !previous || entry.parentID !== previous.parentID ||
          entry.projectID !== previous.projectID ||
          !!entry.deleted !== !!previous.deleted;
        if (delta && !topology) return;
        observe(entry);
        if (entry.deleted) {
          this.#retirePolicy(entry.id);
        }
        const attention = !previous ||
          entry.attention.permissions !== previous.attention.permissions ||
          entry.attention.childPermissions !==
            previous.attention.childPermissions;
        // An equal metadata publication is the native pending-inventory signal;
        // title/status/clock/digest-only publications cannot schedule a pass.
        const repeated = previous &&
          JSON.stringify({ ...entry, digest: undefined }) ===
            JSON.stringify({ ...previous, digest: undefined });
        if (!topology && !attention && !repeated) return;
        if (
          topology &&
          (this.#policies.session.size || this.#policies.project.size)
        ) this.#publishPolicy();
        for (const id of topology ? index.descendants(entry.id) : [entry.id]) {
          if (this.#asking.has(id) || this.#policies.session.get(id)) {
            this.#queueSession(id);
          }
        }
      }),
      index.listen((frame) => {
        if (frame.t === "index.snapshot") {
          this.#generation++;
          this.#journal.clear();
          this.#pending.clear();
          this.#asking.clear();
          for (const entry of index.snapshotEntries()) observe(entry);
          this.#scanPolicies();
          this.#resumeReconciliations();
        }
      }),
      index.observeRemoval((id) => {
        this.#asking.delete(id);
        this.#retirePolicy(id);
        for (const child of index.descendants(id)) {
          if (this.#asking.has(child)) this.#queueSession(child);
        }
        if (this.#policies.session.size || this.#policies.project.size) {
          this.#publishPolicy();
        }
      }),
      store.listen((change) => {
        if (change.kind === "policy") {
          this.#revision++;
          if (change.scope === "project") {
            let choices = this.#policies.project.get(change.instance);
            if (!choices) {
              this.#policies.project.set(change.instance, choices = new Map());
            }
            choices.set(change.id, change.enabled);
            this.#projectRevision++;
            this.#scanPolicies(change.instance);
          } else {
            if (change.enabled === null) {
              this.#policies.session.delete(change.id);
            } else this.#policies.session.set(change.id, change.enabled);
            this.#scanPolicies(this.#instance(change.id));
          }
        } else {
          for (const request of change.requests) {
            const key = this.#key(request.session, request.requestID);
            if (!this.#journal.has(key)) continue;
            this.#journal.set(
              key,
              request.outcome === "failed" ? undefined : request.outcome,
            );
          }
        }
        const frame: ServerFrame = change.kind === "policy"
          ? this.snapshot()
          : { t: "approval.activity", sessions: change.sessions };
        for (const listener of this.#listeners) listener(frame);
      }),
    ];
  }
  get(): ApprovalSnapshot {
    return {
      enabled: [...this.#policies.session].filter(([, on]) => on).map(([id]) =>
        id
      ).sort(),
      revision: this.#revision,
      projectRevision: this.#projectRevision,
    };
  }
  snapshot(): ServerFrame {
    return { t: "approvals", approvals: this.get() };
  }
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  close(): void {
    this.#closed = true;
    clearTimeout(this.#retentionTimer);
    this.#retentionTimer = undefined;
    this.#controller.abort();
    for (const stop of this.#stops) stop();
    this.#listeners.clear();
    this.#attempted.clear();
    for (const retry of this.#unavailable.values()) clearTimeout(retry.timer);
    this.#unavailable.clear();
    for (const rec of this.#reconciling.values()) clearTimeout(rec.timer);
    this.#reconciling.clear();
    this.#dirty.clear();
    this.#journal.clear();
    this.#pending.clear();
    this.#manualFallback.clear();
  }
  #retentionExclusions() {
    const excludeSessions = new Set<string>();
    const excludeRequests = new Set<string>();
    function exclude(sessionID: string, requestID: string) {
      excludeRequests.add(JSON.stringify([sessionID, requestID]));
    }
    for (const session of this.#asking) {
      const entry = this.index.snapshotEntry(session);
      const pending = entry?.activity?.permissions;
      if (!pending?.fresh || entry?.activityAuthority === "stale") {
        excludeSessions.add(session);
      } else {
        for (const requestID of pending.keys) exclude(session, requestID);
      }
    }
    for (const [session, requests] of this.#manualFallback) {
      for (const requestID of requests) exclude(session, requestID);
    }
    for (const { sessionID, requestID } of this.#unavailable.values()) {
      exclude(sessionID, requestID);
    }
    for (const { sessionID, requestID } of this.#reconciling.values()) {
      exclude(sessionID, requestID);
    }
    for (const { sessionID, requestID } of this.#flights.values()) {
      exclude(sessionID, requestID);
    }
    for (const requests of this.#pending.values()) {
      for (const { sessionID, requestID } of requests.values()) {
        exclude(sessionID, requestID);
      }
    }
    const allOwnersReady = [...this.#owners.values()].every((owner) =>
      owner.ready
    );
    return { excludeSessions, excludeRequests, allOwnersReady };
  }
  /** Opt-in maintenance; each timer turn owns at most one bounded store batch. */
  startRetention(options: PermissionRetentionOptions = {}): void {
    if (this.#closed || this.#retentionTimer !== undefined) return;
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_PERMISSION_ACTIVITY_MAX_AGE_MS;
    const keepLatest = options.keepLatest ??
      DEFAULT_PERMISSION_ACTIVITY_KEEP_LATEST;
    const minAgeForCountPruneMs = options.minAgeForCountPruneMs ??
      DEFAULT_PERMISSION_ACTIVITY_MIN_COUNT_AGE_MS;
    const batchSize = options.batchSize ??
      DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH;
    const initialDelayMs = options.initialDelayMs ?? 5_000;
    const intervalMs = options.intervalMs ?? 6 * 60 * 60 * 1000;
    const yieldMs = options.yieldMs ?? 15;
    for (
      const [name, value] of Object.entries({
        maxAgeMs,
        keepLatest,
        minAgeForCountPruneMs,
        initialDelayMs,
        intervalMs,
        yieldMs,
      })
    ) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`Expected non-negative retention ${name}`);
      }
    }
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
      throw new TypeError("Expected positive retention batchSize");
    }
    const now = options.now ?? Date.now;
    let beforeID = Number.MAX_SAFE_INTEGER;
    let seen = 0;
    let sweepTime: number | undefined;
    const schedule = (delay: number) => {
      if (!this.#closed) this.#retentionTimer = setTimeout(step, delay);
    };
    const reset = () => {
      beforeID = Number.MAX_SAFE_INTEGER;
      seen = 0;
      sweepTime = undefined;
    };
    const step = () => {
      this.#retentionTimer = undefined;
      if (this.#closed) return;
      try {
        sweepTime ??= now();
        const { excludeSessions, excludeRequests, allOwnersReady } = this
          .#retentionExclusions();
        const result = this.store.pruneSettledActivityBatch({
          beforeID,
          beforeTimeMs: sweepTime - maxAgeMs,
          seenBefore: seen,
          keepLatest,
          allowCountPrune: allOwnersReady,
          minCountAgeBeforeTimeMs: sweepTime - minAgeForCountPruneMs,
          limit: batchSize,
          excludeSessions,
          excludeRequests,
        });
        beforeID = result.nextBeforeID;
        seen = result.nextSeen;
        if (result.done) reset();
        schedule(result.done ? intervalMs : yieldMs);
      } catch (error) {
        reset();
        try {
          options.onError?.(error);
        } finally {
          schedule(intervalMs);
        }
      }
    };
    schedule(initialDelayMs);
  }
  #publishPolicy(): void {
    if (this.#policyScheduled || this.#closed) return;
    this.#policyScheduled = true;
    queueMicrotask(() => {
      this.#policyScheduled = false;
      if (this.#closed) return;
      this.#revision++;
      const frame = this.snapshot();
      for (const listener of this.#listeners) listener(frame);
    });
  }
  #retirePolicy(sessionID: string): void {
    for (const [key, rec] of [...this.#reconciling]) {
      if (rec.sessionID !== sessionID) continue;
      this.#cancelReconcile(key);
      this.#attempted.delete(key);
    }
    if (this.#manualFallback.delete(sessionID)) this.#publishPolicy();
    this.store.setAuto(sessionID, null);
  }
  /** Native allow/block never enter the request inventory. Resolve only asks.
   * Missing/cyclic ancestry cannot authorize a project fallback. */
  decision(id: string): ApprovalDecision {
    return this.#resolveDecision(id, true);
  }
  #resolveDecision(id: string, useSessionOverride: boolean): ApprovalDecision {
    const instance = this.#instance(id);
    if (instance === undefined) return defaultDecision;
    const projectID = this.index.getMetadata(id)?.projectID;
    const seen = new Set<string>();
    for (let current: string | undefined = id; current && !seen.has(current);) {
      if (this.#instance(current) !== instance) break;
      seen.add(current);
      const identity = this.index.hierarchy.identity(current);
      if (this.index.getMetadata(current)?.deleted) break;
      const session = useSessionOverride
        ? this.#policies.session.get(current)
        : undefined;
      if (session !== undefined) {
        return { scope: "session", id: current, enabled: session };
      }
      if (!identity) break;
      if (!identity.parentID) {
        const enabled = projectChoice(
          projectID,
          (key) => this.#policies.project.get(instance)?.get(key),
        );
        return enabled === undefined
          ? defaultDecision
          : { scope: "project", id: projectID!, enabled };
      }
      current = identity.parentID;
    }
    return defaultDecision;
  }
  owner(id: string): string | undefined {
    const rule = this.decision(id);
    return rule.enabled ? rule.id : undefined;
  }
  /** Policy/readiness status, not permission to show or dispatch an ask. */
  attention(id: string): "human" | "automatic-waiting" | "automatic-eligible" {
    if (!this.decision(id).enabled) return "human";
    return this.#native(id)?.ready ? "automatic-eligible" : "automatic-waiting";
  }
  /** Filter the native pending keys, independent of readiness and grace. */
  manualPermissionKeys(id: string, keys: readonly string[]): readonly string[] {
    if (!keys.length || !this.decision(id).enabled) return keys;
    const fallback = this.#manualFallback.get(id);
    return fallback ? keys.filter((key) => fallback.has(key)) : [];
  }
  #markFallback(session: string, id: string): void {
    if (this.#closed) return;
    const entry = this.index.snapshotEntry(session);
    const pending = entry?.activity?.permissions;
    if (
      entry?.deleted ||
      pending?.fresh && entry?.activityAuthority !== "stale" &&
        !pending.keys.includes(id) ||
      this.store.confirmed(session, id)
    ) return;
    const fallback = this.#manualFallback.get(session) ?? new Set<string>();
    if (fallback.has(id)) return;
    fallback.add(id);
    this.#manualFallback.set(session, fallback);
    this.#publishPolicy();
  }
  #clearFallback(session: string, id: string): void {
    const fallback = this.#manualFallback.get(session);
    if (!fallback?.delete(id)) return;
    if (!fallback.size) this.#manualFallback.delete(session);
    this.#publishPolicy();
  }
  /** Only active asks can change presentation when policy or readiness changes. */
  pendingSessions(): Iterable<string> {
    return this.#asking.values();
  }
  hasPendingForInstance(instance: string): boolean {
    for (const rec of this.#reconciling.values()) {
      if (this.#instance(rec.sessionID) === instance) return true;
    }
    for (const id of this.#asking) {
      if (this.#instance(id) === instance) return true;
    }
    for (const [id, pending] of this.#pending) {
      if (pending.size && this.#instance(id) === instance) return true;
    }
    return false;
  }
  #remove(instance: string): void {
    for (const [key, rec] of [...this.#reconciling]) {
      if (this.#instance(rec.sessionID) !== instance) continue;
      this.#cancelReconcile(key);
      this.#attempted.delete(key);
    }
    const owner = this.#owners.get(instance);
    if (owner) {
      owner.ready = false;
      owner.epoch++;
      this.#owners.delete(instance);
    }
    for (const ids of [this.#asking, this.#dirty]) {
      for (const id of ids) if (this.#instance(id) === instance) ids.delete(id);
    }
    for (const partition of [this.#pending, this.#manualFallback]) {
      for (const id of partition.keys()) {
        if (this.#instance(id) === instance) partition.delete(id);
      }
    }
    for (const [key, retry] of this.#unavailable) {
      if (this.#instance(retry.sessionID) !== instance) continue;
      clearTimeout(retry.timer);
      this.#unavailable.delete(key);
      this.#attempted.delete(key);
    }
    this.#publishPolicy();
  }
  #instance(id: string): string | undefined {
    if (!this.instances) return this.#default;
    return this.index.sessionInstance(id) ??
      (this.instances.size === 1 ? this.#default : undefined);
  }
  #key(session: string, requestID: string): string {
    return JSON.stringify([this.#instance(session), "permission", requestID]);
  }
  #native(id: string) {
    const instance = this.#instance(id);
    if (
      !instance ||
      this.instances && !this.instances.get(instance)?.publication().active()
    ) return;
    return this.#owners.get(instance);
  }
  #reportedPermissions(id: string): PermissionRequest[] | undefined {
    const instance = this.#instance(id);
    const runtime = instance && this.instances?.get(instance);
    return runtime
      ? provenReportedPermissions(runtime.harness.core, id)
      : undefined;
  }
  #scanPolicies(instance?: string): void {
    for (const id of this.#asking) {
      if (instance === undefined || this.#instance(id) === instance) {
        this.#queueSession(id);
      }
    }
    for (const [id, enabled] of this.#policies.session) {
      if (
        enabled && (instance === undefined || this.#instance(id) === instance)
      ) this.#enqueue(id);
    }
  }
  #queueSession(id: string): void {
    const decision = this.decision(id);
    if (decision.enabled) {
      this.#enqueue(decision.scope === "session" ? decision.id : id);
    }
  }
  #enqueue(owner?: string): void {
    if (!owner) return;
    this.#dirty.add(owner);
    if (this.#closed || !this.#native(owner)?.ready || this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.#closed) return;
      for (const owner of this.#dirty) {
        if (!this.#native(owner)?.ready) continue;
        this.#dirty.delete(owner);
        this.#scan(owner);
      }
    });
  }
  #resumeRetries(instance?: string): void {
    if (this.#closed) return;
    for (const [key, retry] of this.#unavailable) {
      if (
        !this.#native(retry.sessionID)?.ready ||
        instance !== undefined && this.#instance(retry.sessionID) !== instance
      ) continue;
      if (retry.attempts >= 3 || retry.retryAt > Date.now()) continue;
      retry.retryAt = Infinity;
      clearTimeout(retry.timer);
      retry.timer = undefined;
      this.#attempted.delete(key);
      this.#queueSession(retry.sessionID);
    }
  }
  #retryUnavailable(key: string, sessionID: string, requestID: string): void {
    if (this.#closed) return;
    const previous = this.#unavailable.get(key);
    clearTimeout(previous?.timer);
    const attempts = (previous?.attempts ?? 0) + 1;
    const delay = 250 * 4 ** (attempts - 1);
    const retry = {
      attempts,
      sessionID,
      requestID,
      retryAt: attempts < 3 ? Date.now() + delay : Infinity,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    this.#unavailable.set(key, retry);
    if (attempts < 3) {
      retry.timer = setTimeout(() => this.#resumeRetries(), delay);
    } else this.#markFallback(sessionID, requestID);
  }
  #cancelReconcile(key: string): void {
    const rec = this.#reconciling.get(key);
    if (!rec) return;
    clearTimeout(rec.timer);
    rec.timer = undefined;
    this.#reconciling.delete(key);
  }
  #armReconcileTimer(
    key: string,
    rec: UnknownReconcileEntry,
    delay: number,
  ): void {
    if (this.#closed || this.#reconciling.get(key) !== rec) return;
    clearTimeout(rec.timer);
    rec.nextAt = Date.now() + delay;
    rec.timer = setTimeout(() => {
      rec.timer = undefined;
      void this.#runUnknownReconcile(key);
    }, delay);
  }
  #retryOrExhaustProbe(key: string, rec: UnknownReconcileEntry): void {
    if (this.#closed || this.#reconciling.get(key) !== rec) return;
    rec.running = false;
    rec.probeAttempts++;
    if (rec.probeAttempts >= MAX_AUTO_UNKNOWN_PROBES) {
      this.#cancelReconcile(key);
      this.#markFallback(rec.sessionID, rec.requestID);
      return;
    }
    this.#armReconcileTimer(
      key,
      rec,
      unknownAutoReconcileDelayMs(rec.probeAttempts),
    );
  }
  async #reconcileRefusedMissingOnResend(
    sessionID: string,
    requestID: string,
    native: PermissionNativeOwner,
    epoch: number,
  ): Promise<void> {
    if (this.#closed) return;
    if (!native.capability.currentPermissions) {
      this.#markFallback(sessionID, requestID);
      return;
    }
    try {
      const rows = await native.capability.currentPermissions(
        sessionID,
        this.#controller.signal,
      );
      if (this.#closed) return;
      const stillPresent = rows.some((row) =>
        row.sessionID === sessionID && row.id === requestID
      );
      if (
        this.#native(sessionID) !== native || epoch !== native.epoch ||
        stillPresent
      ) {
        this.#markFallback(sessionID, requestID);
        return;
      }
      this.#attempted.delete(this.#key(sessionID, requestID));
      this.#clearFallback(sessionID, requestID);
    } catch (error) {
      if (!this.#closed) {
        this.#markFallback(sessionID, requestID);
        console.error("permission auto reconcile:", error);
      }
    }
  }
  #scheduleUnknownReconcile(
    key: string,
    sessionID: string,
    requestID: string,
    activityID: number,
    resendsUsed: number,
    probeAttempts = 0,
  ): void {
    if (this.#closed) return;
    this.#cancelReconcile(key);
    const plausible = probeAttempts === 0 &&
      isPlausiblePermissionRemoval(
        this.index.snapshotEntry(sessionID),
        requestID,
      );
    const rec: UnknownReconcileEntry = {
      sessionID,
      requestID,
      activityID,
      resendsUsed,
      probeAttempts,
      accelerated: plausible,
      running: false,
      nextAt: 0,
    };
    this.#reconciling.set(key, rec);
    if (plausible) {
      void this.#runUnknownReconcile(key);
    } else {
      this.#armReconcileTimer(
        key,
        rec,
        unknownAutoReconcileDelayMs(
          probeAttempts > 0 ? probeAttempts : resendsUsed + 1,
        ),
      );
    }
  }
  #resumeReconciliations(instance?: string): void {
    if (this.#closed) return;
    for (const [key, rec] of [...this.#reconciling]) {
      if (
        rec.running || !this.#native(rec.sessionID)?.ready ||
        instance !== undefined && this.#instance(rec.sessionID) !== instance
      ) continue;
      if (rec.nextAt > Date.now()) {
        if (rec.timer === undefined) {
          this.#armReconcileTimer(key, rec, rec.nextAt - Date.now());
        }
        continue;
      }
      clearTimeout(rec.timer);
      rec.timer = undefined;
      void this.#runUnknownReconcile(key);
    }
  }
  async #runUnknownReconcile(key: string): Promise<void> {
    const rec = this.#reconciling.get(key);
    if (!rec || rec.running || this.#closed) return;
    clearTimeout(rec.timer);
    rec.timer = undefined;
    if (this.#flights.has(key)) {
      this.#armReconcileTimer(key, rec, unknownAutoReconcileDelayMs(1));
      return;
    }
    const native = this.#native(rec.sessionID);
    if (native && !native.capability.currentPermissions) {
      this.#cancelReconcile(key);
      this.#markFallback(rec.sessionID, rec.requestID);
      return;
    }
    if (!native || !native.ready) {
      rec.nextAt = 0;
      return;
    }
    rec.running = true;
    const epoch = native.epoch;
    try {
      const rows = await native.capability.currentPermissions!(
        rec.sessionID,
        this.#controller.signal,
      );
      if (this.#closed || this.#reconciling.get(key) !== rec) return;
      if (this.#native(rec.sessionID) !== native || epoch !== native.epoch) {
        rec.running = false;
        rec.nextAt = 0;
        if (this.#native(rec.sessionID)?.ready) {
          this.#armReconcileTimer(
            key,
            rec,
            unknownAutoReconcileDelayMs(Math.max(1, rec.probeAttempts + 1)),
          );
        }
        return;
      }
      if (
        this.store.confirmed(rec.sessionID, rec.requestID) ||
        this.store.unconfirmedManual(rec.sessionID, rec.requestID)
      ) {
        this.#cancelReconcile(key);
        return;
      }
      const offered = rows.find((row) =>
        row.id === rec.requestID && row.sessionID === rec.sessionID
      );
      const rule = this.decision(rec.sessionID);
      const option = offered ? allowOnceOption(offered.options) : undefined;
      const decision = decideUnknownAutoReconcile({
        offered: !!offered,
        ruleEnabled: rule.enabled,
        hasAllowOnce: !!option,
        resendsUsed: rec.resendsUsed,
      });
      switch (decision) {
        case "confirm":
          this.#cancelReconcile(key);
          this.store.confirmAutoStartByID(
            rec.activityID,
            rec.sessionID,
            rec.requestID,
          );
          this.#attempted.delete(key);
          this.#clearFallback(rec.sessionID, rec.requestID);
          return;
        case "retire-policy-off":
          this.#cancelReconcile(key);
          this.store.retireAutoStartByID(
            rec.activityID,
            rec.sessionID,
            rec.requestID,
            autoRecoveryFailure(
              "permission.unconfirmed-policy-off",
              this.index.getMetadata(rec.sessionID)?.title,
            ),
          );
          this.#attempted.delete(key);
          return;
        case "fallback-no-allow-once":
        case "fallback-exhausted":
          this.#cancelReconcile(key);
          this.store.retireAutoStartByID(
            rec.activityID,
            rec.sessionID,
            rec.requestID,
            autoRecoveryFailure(
              "permission.still-pending",
              this.index.getMetadata(rec.sessionID)?.title,
            ),
          );
          this.#markFallback(rec.sessionID, rec.requestID);
          return;
        case "resend":
          if (!offered || !option) return;
          if (!this.#observed(native.capability, offered)) {
            this.#retryOrExhaustProbe(key, rec);
            return;
          }
          await this.#dispatchAutoReply(offered, option, rule, native, {
            generation: this.#generation,
            epoch,
            resendsUsed: rec.resendsUsed + 1,
            reconcile: rec,
          });
      }
    } catch (error) {
      if (this.#closed || this.#reconciling.get(key) !== rec) return;
      if (this.#native(rec.sessionID) !== native || epoch !== native.epoch) {
        rec.running = false;
        rec.nextAt = 0;
        if (this.#native(rec.sessionID)?.ready) {
          this.#armReconcileTimer(
            key,
            rec,
            unknownAutoReconcileDelayMs(Math.max(1, rec.probeAttempts + 1)),
          );
        }
        return;
      }
      this.#retryOrExhaustProbe(key, rec);
      console.error("permission auto reconcile:", error);
    }
  }
  async #dispatchAutoReply(
    request: PermissionRequest,
    option: PermissionRequest["options"][number],
    rule: ApprovalDecision,
    native: PermissionNativeOwner,
    options: {
      generation: number;
      epoch: number;
      resendsUsed: number;
      reconcile?: UnknownReconcileEntry;
      onRefusedMissing?: (key: string, request: PermissionRequest) => void;
    },
  ): Promise<void> {
    const key = this.#key(request.sessionID, request.id);
    const { generation, epoch, resendsUsed, reconcile } = options;
    let admitted = false;
    let unknownActivityID: number | undefined;
    this.#attempted.add(key);
    try {
      await this.#answer(request, {
        sessionID: request.sessionID,
        requestID: request.id,
        optionId: option.id,
      }, {
        rule,
        retireAutoID: reconcile?.activityID,
        onAdmitted: () => {
          admitted = true;
          if (reconcile && this.#reconciling.get(key) === reconcile) {
            this.#cancelReconcile(key);
          }
        },
        onPolicyOff: () => {
          if (!reconcile) return;
          this.#cancelReconcile(key);
          this.store.retireAutoStartByID(
            reconcile.activityID,
            request.sessionID,
            request.id,
            autoRecoveryFailure(
              "permission.unconfirmed-policy-off",
              this.index.getMetadata(request.sessionID)?.title,
            ),
          );
          this.#attempted.delete(key);
        },
        onUnknown: (id) => {
          unknownActivityID = id;
        },
        rejected: (error) => {
          if (generation !== this.#generation || epoch !== native.epoch) return;
          if (
            error.code === "permission.inventory-changed" ||
            error.facts?.status === 404
          ) {
            options.onRefusedMissing?.(key, request);
          } else this.#markFallback(request.sessionID, request.id);
        },
      });
    } catch (error) {
      if (reconcile && !admitted) {
        if (
          error instanceof OperationFailure && error.outcome === "unavailable"
        ) {
          if (this.#closed || this.#reconciling.get(key) !== reconcile) return;
          reconcile.running = false;
          reconcile.nextAt = 0;
          if (this.#native(reconcile.sessionID)?.ready) {
            this.#armReconcileTimer(
              key,
              reconcile,
              unknownAutoReconcileDelayMs(
                Math.max(1, reconcile.probeAttempts + 1),
              ),
            );
          }
        } else if (this.#reconciling.get(key) === reconcile) {
          this.#cancelReconcile(key);
          if (this.store.confirmed(request.sessionID, request.id)) {
            this.#attempted.delete(key);
            this.#clearFallback(request.sessionID, request.id);
          } else if (
            !this.store.unconfirmedManual(request.sessionID, request.id) &&
            !this.#flights.has(key)
          ) this.#markFallback(request.sessionID, request.id);
        }
        return;
      }
      if (
        error instanceof OperationFailure &&
        (error.code === "permission.inventory-changed" ||
          error.facts?.status === 404)
      ) {
        if (options.onRefusedMissing) throw error;
        await this.#reconcileRefusedMissingOnResend(
          request.sessionID,
          request.id,
          native,
          epoch,
        );
        return;
      }
      if (
        error instanceof OperationFailure && error.outcome === "unavailable"
      ) {
        this.#retryUnavailable(key, request.sessionID, request.id);
      } else {
        clearTimeout(this.#unavailable.get(key)?.timer);
        this.#unavailable.delete(key);
        if (error instanceof OperationFailure && error.outcome === "unknown") {
          if (
            unknownActivityID !== undefined &&
            native.capability.currentPermissions
          ) {
            this.#scheduleUnknownReconcile(
              key,
              request.sessionID,
              request.id,
              unknownActivityID,
              resendsUsed,
            );
          } else if (
            generation === this.#generation && epoch === native.epoch
          ) {
            this.#markFallback(request.sessionID, request.id);
          }
        }
      }
      if (!this.#closed) console.error("permission auto reply:", error);
    }
  }
  #scan(root: string): void {
    const running = this.#scans.get(root);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: true };
    const native = this.#native(root);
    if (!native) return;
    this.#scans.set(root, state);
    void (async () => {
      const refusedMissing = new Map<string, PermissionRequest>();
      try {
        while (state.again && !this.#closed && native.ready) {
          state.again = false;
          const generation = this.#generation;
          const epoch = native.epoch;
          // Ordinary policy work comes from observed asks. Only a rejected
          // effect needs the authoritative settlement inventory.
          const hasCurrent = refusedMissing.size &&
            native.capability.currentPermissions;
          let rows: PermissionRequest[];
          if (hasCurrent) {
            const sessions = refusedMissingQuerySessions(
              root,
              refusedMissing.values(),
            );
            const batches = await Promise.all(
              sessions.map((session) =>
                native.capability.currentPermissions!(
                  session,
                  this.#controller.signal,
                )
              ),
            );
            const merged = new Map<string, PermissionRequest>();
            for (const batch of batches) {
              for (const row of batch) {
                merged.set(this.#key(row.sessionID, row.id), row);
              }
            }
            rows = [...merged.values()];
          } else {
            rows = this.#reportedPermissions(root) ??
              await native.capability.listPermissions(
                root,
                this.#controller.signal,
                true,
              );
          }
          if (
            this.#closed || generation !== this.#generation ||
            epoch !== native.epoch
          ) {
            refusedMissing.clear();
            state.again = !this.#closed;
            continue;
          }
          const requests = rows.filter((request) =>
            this.#native(request.sessionID) === native
          );
          if (native.capability.currentPermissions && refusedMissing.size) {
            for (const { sessionID, id } of requests) {
              if (
                refusedMissing.get(this.#key(sessionID, id))?.sessionID ===
                  sessionID
              ) {
                this.#markFallback(sessionID, id);
              }
            }
          }
          refusedMissing.clear();
          const keys = new Map(
            requests.map((request) => [
              this.#key(request.sessionID, request.id),
              { sessionID: request.sessionID, requestID: request.id },
            ]),
          );
          const previous = this.#pending.get(root);
          this.#pending.set(root, keys);
          for (const key of previous?.keys() ?? []) {
            if (
              keys.has(key) || this.#flights.has(key) ||
              this.#reconciling.has(key) ||
              [...this.#pending.values()].some((set) => set.has(key))
            ) continue;
            this.#journal.delete(key);
          }
          const unknown = requests.filter((request) =>
            !this.#journal.has(this.#key(request.sessionID, request.id))
          ).map((request) => ({
            session: request.sessionID,
            requestID: request.id,
          }));
          const states = this.store.states(
            unknown,
            this.#bootActivityWatermark,
          );
          for (const request of unknown) {
            this.#journal.set(
              this.#key(request.session, request.requestID),
              states[JSON.stringify([request.session, request.requestID])],
            );
          }
          for (const request of requests) {
            if (this.#closed) return;
            if (generation !== this.#generation || epoch !== native.epoch) {
              state.again = true;
              break;
            }
            const key = this.#key(request.sessionID, request.id);
            const rule = this.decision(request.sessionID);
            const option = allowOnceOption(request.options);
            const action = decideAutoScanAction({
              ruleEnabled: rule.enabled,
              hasAllowOnce: !!option,
              journal: this.#journal.get(key),
              inFlight: this.#flights.has(key),
              attempted: this.#attempted.has(key),
              reconciling: this.#reconciling.has(key),
            });
            if (action === "fallback") {
              this.#markFallback(request.sessionID, request.id);
              continue;
            }
            if (action !== "dispatch" || !option) continue;
            if (!this.#observed(native.capability, request)) continue;
            try {
              await this.#dispatchAutoReply(request, option, rule, native, {
                generation,
                epoch,
                resendsUsed: 0,
                onRefusedMissing: (key, request) =>
                  refusedMissing.set(key, request),
              });
            } catch (error) {
              if (
                error instanceof OperationFailure &&
                (error.code === "permission.inventory-changed" ||
                  error.facts?.status === 404)
              ) {
                state.again = true;
                continue;
              }
              throw error;
            }
          }
        }
      } catch (error) {
        if (!this.#closed) console.error("permission auto list:", error);
      } finally {
        this.#scans.delete(root);
        if (state.again && !this.#closed && native.ready) {
          this.#enqueue(root);
        }
      }
    })();
  }
  #observed(capability: PermissionsCapability, request: PermissionRequest) {
    const port = capability.pendingReply;
    if (!port) return request;
    const identity = port.identify(request.id);
    return identity?.sessionID === request.sessionID
      ? port.observed(identity)
      : undefined;
  }
  async reply(
    input: PermissionReply,
    operation?: OperationContext,
    verified?: PermissionRequest,
    custody?: { resending: boolean },
  ): Promise<void> {
    const native = this.#checkNative(input.sessionID);
    const epoch = native.epoch;
    const requests = verified
      ? [verified]
      : this.#reportedPermissions(input.sessionID) ??
        await native.capability.listPermissions(
          input.sessionID,
          operation?.signal,
          true,
        );
    const request = requests.find((request) =>
      request.id === input.requestID && request.sessionID === input.sessionID
    );
    if (!request || !verified && !this.#observed(native.capability, request)) {
      throw rejectedReply(
        "Permission request is no longer pending in this session",
        operation,
      );
    }
    this.#checkNative(input.sessionID, epoch, native);
    await this.#answer(request, input, undefined, operation, custody);
  }
  /** Retire the exact custody owner's unconfirmed manual start after fresh exact
   * native proof that the permission is still pending, preserving manual fallback. */
  unsettleManualStart(
    sessionID: string,
    requestID: string,
    operation: OperationContext,
  ): boolean {
    if (this.#closed) return false;
    const owner = manualReplyOwner(operation.key);
    const retired = this.store.retireManualStart(
      sessionID,
      requestID,
      owner,
      manualUnsettledFailure(this.index.getMetadata(sessionID)?.title),
    );
    const key = this.#key(sessionID, requestID);
    if (retired > 0 && this.#journal.has(key)) {
      this.#journal.set(key, "started");
    }
    if (retired > 0 || !this.store.confirmed(sessionID, requestID)) {
      this.#markFallback(sessionID, requestID);
    }
    return retired > 0;
  }
  async #answer(
    request: PermissionRequest,
    input: PermissionReply,
    automatic?: {
      rule: ApprovalDecision;
      rejected(error: OperationFailure): void;
      retireAutoID?: number;
      onAdmitted?: () => void;
      onPolicyOff?: () => void;
      onUnknown?: (activityID: number) => void;
    },
    operation?: OperationContext,
    custody?: { resending: boolean },
  ): Promise<void> {
    const rule = automatic?.rule;
    const option = request.options.find((option) =>
      option.id === input.optionId
    );
    if (!option) {
      throw rejectedReply("Permission option is no longer offered", operation);
    }
    const key = this.#key(request.sessionID, request.id);
    if (this.#closed) {
      throw rejectedReply("Server is stopping", operation);
    }
    const native = this.#checkNative(request.sessionID);
    const epoch = native.epoch;
    if (
      this.#flights.has(key) ||
      this.store.confirmed(request.sessionID, request.id)
    ) {
      throw rejectedReply(
        "Permission request is already being answered",
        operation,
      );
    }
    const manualOwner = custody && operation
      ? manualReplyOwner(operation.key)
      : undefined;
    const stillAllowed = () => {
      const current = this.decision(request.sessionID);
      return current.enabled && current.scope === rule?.scope &&
        current.id === rule?.id;
    };
    if (rule && !stillAllowed()) {
      this.#attempted.delete(key);
      automatic?.onPolicyOff?.();
      return;
    }
    if (!rule) this.#cancelReconcile(key);
    this.#flights.set(key, {
      sessionID: request.sessionID,
      requestID: request.id,
    });
    const recheckDispatch = () => {
      if (this.#closed) throw rejectedReply("Server is stopping", operation);
      this.#checkNative(request.sessionID, epoch, native);
      if (rule && !stillAllowed()) {
        this.#attempted.delete(key);
        this.#queueSession(request.sessionID);
        throw new OperationFailure(
          "rejected",
          "permission.policy-off",
          new Error("Automatic policy changed before dispatch"),
          {
            reason:
              "Automatic approval was disabled before the reply was sent.",
          },
        );
      }
    };
    const context = operation ?? (rule
      ? {
        key: {
          clientID: this.#requestIdentity,
          key: crypto.randomUUID(),
          window: this.#requestIdentity,
        },
        signal: this.#controller.signal,
        progress() {},
        beforeEffect: () => {
          recheckDispatch();
          return Promise.resolve();
        },
        checkpoint: () => Promise.resolve(),
      } satisfies OperationContext
      : undefined);
    const reply = permissionActivityReply(option.kind);
    const activity = {
      session: request.sessionID,
      requestID: request.id,
      request: JSON.stringify(
        reply === "option" ? { ...request, optionId: option.id } : request,
      ),
      reply,
      source: rule ? "auto" as const : "manual" as const,
      owner: rule?.scope === "session" ? rule.id : manualOwner,
      rule: rule && JSON.stringify(rule),
      // While unsettled, the immutable intent receipt alone keeps this input.
      message: custody ? undefined : input.message,
    };
    const admission = {
      activity,
      ancestors: this.index.hierarchy.ancestors(request.sessionID),
      bootWatermark: this.#bootActivityWatermark,
      targetLabel: this.index.getMetadata(request.sessionID)?.title,
      retireAutoID: automatic?.retireAutoID,
      ...(custody?.resending && { recovering: true as const }),
    };
    const finish = (
      id: number,
      result: Parameters<PermissionStore["finish"]>[1],
    ) => {
      this.store.finish(id, result);
    };
    try {
      const started = beginApprovalActivity(this.store, admission);
      if (started.state === "confirmed") {
        throw rejectedReply(
          "Permission request is already being answered",
          operation,
        );
      }
      if (started.state !== "started") throw unconfirmedReply();
      automatic?.onAdmitted?.();
      try {
        await context?.beforeEffect();
        recheckDispatch();
        if (rule) await native.capability.replyPermission(input, context, true);
        else await native.capability.replyPermission(input, context);
      } catch (error) {
        if (
          !this.#closed && rule && error instanceof OperationFailure &&
          error.outcome === "unknown"
        ) automatic?.onUnknown?.(started.id);
        if (
          !this.#closed && (!context ||
            error instanceof OperationFailure && error.outcome !== "unknown")
        ) {
          await finish(started.id, {
            outcome: "failed",
            failure: JSON.stringify(
              {
                code: error instanceof OperationFailure
                  ? error.code
                  : "permission.reply",
                retry: error instanceof OperationFailure &&
                    error.outcome === "unavailable"
                  ? "same-intent"
                  : "new-intent",
                diagnosticID: error instanceof OperationFailure
                  ? error.diagnosticID
                  : crypto.randomUUID(),
                facts: {
                  ...(error instanceof OperationFailure ? error.facts : {}),
                  action: "permission.reply",
                  actionLabel: rule
                    ? "Automatic permission reply"
                    : "Permission reply",
                  target: {
                    label: this.index.getMetadata(request.sessionID)?.title,
                  },
                  reason: error instanceof OperationFailure
                    ? error.facts?.reason ??
                      (error.outcome === "unavailable"
                        ? "The native connection is not ready. The reply was not sent."
                        : "The native refused this reply.")
                    : "The permission reply failed.",
                  recovery: rule && error instanceof OperationFailure &&
                      error.outcome === "unavailable"
                    ? "OTK will retry when the native connection is ready."
                    : "Review this request before trying again.",
                },
              } satisfies PublicFailure,
            ),
            error: error instanceof OperationFailure
              ? error.facts?.reason ??
                (error.outcome === "unavailable"
                  ? "The native connection is not ready. The reply was not sent."
                  : "The native refused this reply.")
              : error instanceof Error
              ? error.message
              : typeof error === "string"
              ? error
              : "Permission reply failed",
          });
          if (!rule) {
            if (this.#journal.has(key)) this.#journal.set(key, "started");
            this.#markFallback(request.sessionID, request.id);
          }
          if (!context?.signal.aborted && definitiveRejection(error)) {
            automatic?.rejected(error);
          }
        }
        throw error;
      }
      // A failed or lost commit acknowledgement is not evidence of a failed
      // native reply. Leave the started record as the no-resend fence.
      if (!this.#closed) {
        await finish(started.id, {
          outcome: "confirmed",
          ...(custody && input.message !== undefined && {
            message: input.message,
          }),
        });
        this.#clearFallback(request.sessionID, request.id);
      }
    } finally {
      this.#flights.delete(key);
    }
  }
  #checkNative(
    sessionID: string,
    epoch?: number,
    previous?: { capability: PermissionsCapability },
  ) {
    const native = this.#native(sessionID);
    if (
      !native?.ready || epoch !== undefined && epoch !== native.epoch ||
      previous && native !== previous
    ) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        new Error("Native connection is not ready"),
        {
          reason: "The native connection is not ready. The reply was not sent.",
        },
      );
    }
    return native;
  }
  async #preview(
    ctx: RpcContext,
    directory: string,
    selectTarget: () => SessionTarget,
  ): Promise<PermissionPreview> {
    const signal = ctx.execution?.signal ?? ctx.request?.signal;
    try {
      const target = selectTarget();
      const owner = target.sessionAdmission?.instanceID ?? this.#default;
      const runtime = this.instances?.get(owner);
      const generation = target.providerGeneration;
      const port = target.harness.capabilities.projectEdit;
      if (
        !port || target.available === false ||
        runtime && runtime.connectionState !== "connected"
      ) return unresolvedPreview;
      const read = port.read(directory, signal);
      const project = await (ctx.execution?.wait?.(read) ?? read);
      if (
        target.providerGeneration !== generation ||
        target.sessionAdmission?.active() === false ||
        project.directory !== directory || !project.projectID
      ) return unresolvedPreview;
      const projectEnabled = projectChoice(project.projectID, (projectID) =>
        this.#policies.project.get(owner)?.get(projectID)) ?? null;
      return {
        ready: true,
        effective: projectEnabled === true,
        projectEnabled,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error instanceof OperationFailure && error.outcome === "unavailable" ||
        error instanceof HarnessError && error.code === "project.missing"
      ) return unresolvedPreview;
      throw error;
    }
  }
  register(rpc: RpcRegistry): void {
    rpc.register("permission.preview", {
      execution: readExecution((p: { directory: string }) => ({
        directory: p.directory,
      }), true),
      params: (p) => ({
        directory: projectPath(text(p, "directory")!),
        instance: text(p, "instance", true),
      }),
      handler: (ctx, { directory, instance }) =>
        this.#preview(
          ctx,
          directory,
          () =>
            instance !== undefined
              ? ctx.instanceTarget(instance)
              : ctx.placedTarget({ directory }),
        ),
    });
    rpc.register("permission.auto", {
      execution: {
        ...preparedLocalExecution(
          (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
          policyReceipt,
        ),
        ordering: "target",
      },
      params(p) {
        if (p.enabled !== null && typeof p.enabled !== "boolean") {
          throw new HarnessError(
            "params",
            "Expected a session approval choice",
          );
        }
        return { sessionID: sessionID(p)!, enabled: p.enabled };
      },
      handler: async (ctx, input) => {
        let identity = this.index.hierarchy.identity(input.sessionID);
        const deleted = () => this.index.getMetadata(input.sessionID)?.deleted;
        if (input.enabled && deleted()) {
          throw new HarnessError(
            "permission",
            "Deleted sessions cannot enable auto-approve",
          );
        }
        // Stored choices were admitted for roots. Revoking one is local even
        // when its identity is outside the current index window. New choices
        // still need root proof, and enabling always revalidates with native.
        if (
          input.enabled === true ||
          (input.enabled === false && !identity && !deleted() &&
            !this.#policies.session.has(input.sessionID))
        ) {
          const ready = ctx.sessionReads.for(ctx.sessionTarget(input.sessionID))
            .identities(
              [input.sessionID],
              ctx.execution?.signal,
            );
          identity = (await (ctx.execution?.wait?.(ready) ?? ready)).find(
            (row) => row.id === input.sessionID,
          );
          if (!identity && input.enabled) {
            throw new HarnessError(
              "session",
              "That session is no longer available.",
            );
          }
          if (!canAutoApprove(identity) && input.enabled) {
            throw new HarnessError(
              "permission",
              "Cannot enable auto-approve on a helper session; it inherits its parent policy",
            );
          }
        }
        if (this.#closed) {
          throw new HarnessError("permission", "Server is stopping");
        }
        const current = this.index.hierarchy.identity(input.sessionID) ??
          identity;
        const choice = {
          ...input,
          root: current ? canAutoApprove(current) : undefined,
          deleted: !!deleted(),
        };
        return localWrite(ctx, (tx) => {
          const changed = writeSessionChoice(this.store, choice, tx);
          return {
            enabled: this.store.enabled(),
            revision: this.#revision + (changed ? 1 : 0),
          };
        }, policyReceipt);
      },
    });
    const target = (
      p: Record<string, unknown>,
    ): ProjectEditTarget & { instance: string } => ({
      directory: projectPath(text(p, "directory")!),
      projectID: text(p, "projectID")!,
      instance: text(p, "instance", true) ?? this.#default,
    });
    rpc.register("permission.project.get", {
      execution: readExecution((p: ProjectEditTarget) => ({
        directory: p.directory,
      })),
      params: target,
      handler: (_ctx, input) => ({
        enabled:
          this.#policies.project.get(input.instance)?.get(input.projectID) ===
            true,
      }),
    });
    rpc.register("permission.project.set", {
      execution: {
        ...preparedLocalExecution(
          (p: ProjectEditTarget & { instance: string }) => ({
            directory: p.directory,
            resource: (this.instances?.size ?? 1) > 1
              ? JSON.stringify([p.instance, p.projectID])
              : p.projectID,
          }),
          projectReceipt,
        ),
        ordering: "target",
      },
      params(p) {
        if (typeof p.enabled !== "boolean" || typeof p.expected !== "boolean") {
          throw new HarnessError("params", "Expected project approval values");
        }
        return { ...target(p), enabled: p.enabled, expected: p.expected };
      },
      handler: async (ctx, input) => {
        const runtime = this.instances?.get(input.instance);
        const witness = runtime?.publication();
        const read = (this.instances
          ? witness?.active() && runtime?.harness
          : input.instance === this.#default && ctx.harness) || undefined;
        const port = read?.capabilities.projectEdit;
        if (!port || !projectKey(input.projectID)) {
          throw new HarnessError(
            "project.target",
            "This checkout has no independent native project policy",
          );
        }
        const pending = port.read(input.directory, ctx.execution?.signal);
        const current = await (ctx.execution?.wait?.(pending) ?? pending);
        if (
          current.directory !== input.directory ||
          current.projectID !== input.projectID
        ) {
          throw new HarnessError(
            "project.target",
            "The native project changed. Reopen project settings.",
          );
        }
        if (this.#closed || witness && !witness.active()) {
          throw new HarnessError("permission", "Server is stopping");
        }
        const { instance, projectID, enabled, expected } = input;
        const choice = { instance, projectID, enabled, expected };
        return localWrite(
          ctx,
          (tx) =>
            writeProjectChoice(this.store, choice, tx),
          projectReceipt,
        );
      },
    });
    rpc.register("permission.activity", {
      execution: readExecution((p: { sessionID: string }) => ({
        sessionID: p.sessionID,
      })),
      params(p) {
        if (
          p.before !== undefined &&
          (!Number.isSafeInteger(p.before) || Number(p.before) <= 0)
        ) throw new HarnessError("params", "Expected positive activity cursor");
        return {
          sessionID: sessionID(p)!,
          before: p.before as number | undefined,
        };
      },
      handler: (_ctx, input): PermissionActivityPage => {
        const rows = this.store.list(
          [input.sessionID],
          input.before,
          ACTIVITY_PAGE_SIZE + 1,
        );
        const entries = rows.slice(0, ACTIVITY_PAGE_SIZE).map(
          function journalEntry(row) {
            const { optionId, ...request } = parseJson(row.request) as
              & PermissionRequest
              & { optionId?: string };
            return {
              id: row.id,
              request,
              reply: row.reply,
              ...(row.reply === "option" ? { optionId } : {}),
              source: row.source,
              owner: row.source === "auto" ? row.owner : undefined,
              ...(row.rule === undefined
                ? {}
                : { rule: parseJson(row.rule) as ApprovalDecision }),
              message: row.message,
              time: row.time,
              outcome: row.outcome,
              error: row.error,
              ...(row.failure
                ? { failure: parseJson(row.failure) as PublicFailure }
                : {}),
            };
          },
        );
        return {
          entries,
          before: rows.length > ACTIVITY_PAGE_SIZE
            ? entries.at(-1)!.id
            : undefined,
        };
      },
    });
  }
}
