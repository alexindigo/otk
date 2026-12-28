// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AppliedSelection,
  type AvailableModelEntry,
  type ContainerDrainSummary,
  type DiagnosticSink,
  errorMessage,
  type ExecutionScope,
  isCancellation,
  type NativeSessionSummary,
  OperationFailure,
  OTHER_CONTAINER_PROGRAM,
  type SessionQuiescenceResult,
  type SessionTransferCapability,
  type SessionTransferWitness,
} from "@otk/protocol";
import type {
  ContainerDrainRecord,
  ContainerDrainsStore,
  HeldTranscripts,
  PermissionStore,
  ProfileInstancesStore,
  Requests,
  SessionDirectory,
  StoreWrite,
} from "@otk/store";
import type { OwnershipMap } from "../index/ownership.ts";
import type { SessionReads } from "../index/session-reads.ts";
import type { IndexStore } from "../index/store.ts";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";
import type { MigratingSessions } from "../requests/migrating.ts";
import { terminalOwner } from "../terminals/ownership.ts";
import type { TerminalTracking } from "../terminals/tracking.ts";
import type { ProgramContainerRuntime } from "./program-container-runtime.ts";

export const DEFAULT_DRAIN_BACKOFF_MS: readonly number[] = [
  2_000,
  10_000,
  30_000,
];
export const DEFAULT_DRAIN_MAX_ATTEMPTS = 3;
export const DEFAULT_DRAIN_PERIODIC_MS = 15_000;

export interface DrainLiveMetrics {
  moved: number;
  busy: number;
  blocked: number;
  remaining: number;
  missingModels: readonly string[];
  blockedReason?: string;
  warning?: string;
}

export interface ModelAvailabilityVerdict {
  state: "available" | "missing" | "unknown";
  missing?: string;
}

export interface TreeModelAvailabilityVerdict {
  state: "available" | "missing" | "unknown";
  missingModels: readonly string[];
  blockedReason?: string;
}

export interface DrainPromptLedgerPort {
  hasPending(sessionID: string): boolean;
  observeSettlement(listener: (sessionID: string) => void): () => void;
}

export interface DrainFormsPort {
  hasPendingForSession(sessionID: string): boolean;
  listen(listener: () => void): () => void;
}

export interface ContainerDrainDeps {
  store: ContainerDrainsStore;
  runtime: ProgramContainerRuntime;
  instances: InstanceRegistry;
  ownership: OwnershipMap;
  index: IndexStore;
  migrating: MigratingSessions;
  directory: SessionDirectory;
  heldTranscripts: HeldTranscripts;
  sessionReads: Pick<SessionReads, "for">;
  permissions?: PermissionStore;
  profileInstances?: ProfileInstancesStore;
  promptLedger?: DrainPromptLedgerPort;
  requests?: Pick<Requests, "hasUnsettledForSession">;
  forms?: DrainFormsPort;
  terminals?: Pick<TerminalTracking, "processes" | "listen">;
  hydrateTarget?: (
    instanceID: string,
    ids: readonly string[],
    signal?: AbortSignal,
  ) => Promise<void>;
  diagnostic: DiagnosticSink;
  options?: {
    backoffMs?: readonly number[];
    maxAttempts?: number;
    periodicIntervalMs?: number;
    now?: () => number;
  };
}

function explicitVariant(variant: string | undefined): string | undefined {
  return variant !== undefined && variant !== "" && variant !== "default"
    ? variant
    : undefined;
}

/** Format an effective model selection for user-facing missing-model reports. */
export function formatModelSelection(
  selection: AppliedSelection,
): string | undefined {
  if (!selection.model) return undefined;
  const base = `${selection.model.provider}/${selection.model.model}`;
  const variant = explicitVariant(selection.variant);
  return variant ? `${base} (${variant})` : base;
}

/** Check one effective `(provider, model, variant)` selection against a live target catalog. */
export function checkModelAvailability(
  selection: AppliedSelection,
  catalog: readonly AvailableModelEntry[] | undefined,
): ModelAvailabilityVerdict {
  if (!selection.model) return { state: "available" };
  if (catalog === undefined) return { state: "unknown" };
  const match = catalog.find((entry) =>
    entry.provider === selection.model!.provider &&
    entry.model === selection.model!.model
  );
  if (!match) {
    return { state: "missing", missing: formatModelSelection(selection)! };
  }
  const variant = explicitVariant(selection.variant);
  if (variant !== undefined && !match.variants.includes(variant)) {
    return { state: "missing", missing: formatModelSelection(selection)! };
  }
  return { state: "available" };
}

/**
 * Evaluate the 3-state model/effort gate for a quiescent session tree.
 * Per addendum 1, once no subagent in the tree is running, only the root/parent
 * session's effective selection is checked against the target catalog; finished
 * subagents' historical models migrate as history and do not block the parent.
 * When the model (or missing variant) is absent on the source container too
 * (retired/removed model, removed provider, or test fixture model), moving the
 * idle session loses no capability and does not block the upgrade.
 */
export function checkTreeModelAvailability(
  rootSelection: AppliedSelection,
  targetCatalog: readonly AvailableModelEntry[] | undefined,
  sourceCatalog?: readonly AvailableModelEntry[] | undefined,
): TreeModelAvailabilityVerdict {
  const verdict = checkModelAvailability(rootSelection, targetCatalog);
  if (verdict.state === "available") {
    return { state: "available", missingModels: [] };
  }
  if (verdict.state === "unknown") {
    return { state: "unknown", missingModels: [] };
  }
  if (sourceCatalog !== undefined) {
    const targetHasModel = checkModelAvailability(
      { model: rootSelection.model },
      targetCatalog,
    ).state === "available";
    const sourceSelection = targetHasModel
      ? rootSelection
      : { model: rootSelection.model };
    if (
      checkModelAvailability(sourceSelection, sourceCatalog).state === "missing"
    ) {
      return { state: "available", missingModels: [] };
    }
  }
  const missing = verdict.missing!;
  return {
    state: "missing",
    missingModels: [missing],
    blockedReason:
      `Missing on new container: ${missing} -- sign in on the new container`,
  };
}

/** Compare two native transfer witnesses for exact equality including child set. */
export function witnessMatches(
  a: SessionTransferWitness,
  b: SessionTransferWitness,
): boolean {
  if (
    a.messageCount !== b.messageCount ||
    a.lastMessageID !== b.lastMessageID ||
    a.timeUpdated !== b.timeUpdated ||
    a.childIDs.length !== b.childIDs.length
  ) {
    return false;
  }
  const left = [...a.childIDs].sort();
  const right = [...b.childIDs].sort();
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/** Walk parent pointers safely to locate the root session ID of a tree. */
export function findRootSessionID(
  sessionID: string,
  parentOf: (id: string) => string | undefined,
): string {
  const seen = new Set<string>([sessionID]);
  let current = sessionID;
  for (;;) {
    const parent = parentOf(current);
    if (!parent || seen.has(parent)) return current;
    seen.add(parent);
    current = parent;
  }
}

/** Order a session tree in deterministic parent-before-child topological order. */
export function buildSessionTree(
  rootID: string,
  childrenByParent: ReadonlyMap<string, readonly string[]>,
): string[] {
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    ordered.push(id);
    const children = [...new Set(childrenByParent.get(id) ?? [])].sort();
    for (const child of children) visit(child);
  };
  visit(rootID);
  return ordered;
}

/** Exponential retry backoff delay for a 1-based failed tree attempt count. */
export function drainBackoffMs(
  attempt: number,
  schedule: readonly number[] = DEFAULT_DRAIN_BACKOFF_MS,
): number {
  if (!schedule.length) return 0;
  const index = Math.max(0, Math.min(attempt - 1, schedule.length - 1));
  return schedule[index];
}

/** Next durable failure state and retry decision for a failing drain tree. */
export function drainFailureTransition(
  prevAttempts: number,
  maxAttempts: number,
): { attempts: number; state: "failed" | "blocked"; retry: boolean } {
  const attempts = prevAttempts + 1;
  const terminal = attempts >= maxAttempts;
  return {
    attempts,
    state: terminal ? "failed" : "blocked",
    retry: !terminal,
  };
}

/** Sanitize a drain failure reason so ContainerDrainsStore's key() check never rejects it. */
export function sanitizeDrainReason(
  raw: string,
  fallback = "Quiescence read failed",
): string {
  const cleaned = raw.replaceAll("\0", "").trim().slice(0, 4096).trim();
  return cleaned.length ? cleaned : fallback;
}

/** Project one profile's wire `ContainerDrainSummary` from durable + live state. */
export function buildDrainSummary(
  record: ContainerDrainRecord,
  role: "source" | "target",
  metrics: DrainLiveMetrics,
): ContainerDrainSummary {
  const peerInstance = role === "source"
    ? record.targetInstance ?? ""
    : record.sourceInstance;
  return {
    id: record.id,
    role,
    peerInstance,
    state: record.state,
    moved: metrics.moved,
    busy: metrics.busy,
    blocked: metrics.blocked,
    remaining: metrics.remaining,
    ...(metrics.missingModels.length
      ? { missingModels: [...metrics.missingModels] }
      : {}),
    ...(metrics.blockedReason ? { blockedReason: metrics.blockedReason } : {}),
    ...(metrics.warning ? { warning: metrics.warning } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

function emptyMetrics(): DrainLiveMetrics {
  return {
    moved: 0,
    busy: 0,
    blocked: 0,
    remaining: 0,
    missingModels: [],
  };
}

/** Locate a matching same-kind secondary slot on the target container profile. */
export function findMatchingSecondarySlot<
  T extends {
    readonly descriptor: { readonly id: string; readonly kind: string };
  },
>(
  sourceSlot: T,
  targetProfileID: string,
  targetSlots: readonly T[],
): T | undefined {
  return targetSlots.find((candidate) =>
    candidate.descriptor.id !== targetProfileID &&
    candidate.descriptor.kind === sourceSlot.descriptor.kind
  );
}

/** Decide whether a cancelled drain's empty target should be demoted so source becomes current again. */
export function canReconcileCancelledEmptyTarget(input: {
  drainState: ContainerDrainRecord["state"];
  sourceKnown: boolean;
  targetKnown: boolean;
  sourceStaged: boolean;
  targetStaged: boolean;
  targetIsCurrent: boolean;
  sourceIsPreviousCurrent: boolean;
  isLatestDrainForTarget: boolean;
  hasLiveDrain: boolean;
  targetLiveSessions: number;
  targetHasActiveEffect: boolean;
  targetOpenPtys: number;
  hasPendingImports: boolean;
}): boolean {
  return input.drainState === "cancelled" &&
    input.sourceKnown &&
    input.targetKnown &&
    !input.sourceStaged &&
    !input.targetStaged &&
    input.targetIsCurrent &&
    input.sourceIsPreviousCurrent &&
    input.isLatestDrainForTarget &&
    !input.hasLiveDrain &&
    input.targetLiveSessions === 0 &&
    !input.targetHasActiveEffect &&
    input.targetOpenPtys === 0 &&
    !input.hasPendingImports;
}

/** Stable non-oscillating warning text across one or more late-activity sessions. */
export function formatLateActivityWarning(
  sessionIDs: ReadonlySet<string>,
): string | undefined {
  if (!sessionIDs.size) return undefined;
  if (sessionIDs.size === 1) {
    const [only] = sessionIDs;
    return `Late activity observed on previous container for session ${only} after transfer`;
  }
  return `Late activity observed on previous container for ${sessionIDs.size} sessions after transfer`;
}

function drainRejection(code: string, reason: string): OperationFailure {
  return new OperationFailure("rejected", code, undefined, { reason });
}

/** Coordinates staged rolling container upgrades and safe automatic session draining. */
export class ContainerDrainCoordinator {
  readonly #stop = new AbortController();
  readonly #listeners = new Set<() => void>();
  readonly #globalStops: (() => void)[] = [];
  readonly #drainAborts = new Map<string, AbortController>();
  readonly #drainWatchers = new Map<string, (() => void)[]>();
  readonly #deferredCleanup = new Map<string, Map<string, Set<string>>>();
  readonly #deferredCleanupStops = new Map<string, () => void>();
  readonly #sessionLocks = new Map<string, Promise<void>>();
  readonly #promoting = new Map<string, Promise<void>>();
  readonly #pendingCancels = new Set<string>();
  readonly #retireInventoryAttempts = new Map<string, number>();
  readonly #cleanedImports = new Set<string>();
  readonly #runningPasses = new Map<string, Promise<void>>();
  readonly #dirtyPasses = new Set<string>();
  readonly #bootstraps = new Map<string, Promise<void>>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryAfter = new Map<string, number>();
  readonly #metrics = new Map<string, DrainLiveMetrics>();
  readonly #warnings = new Map<string, string>();
  readonly #lateActivitySessions = new Map<string, Set<string>>();
  readonly #staleCatalogTargets = new Set<string>();
  readonly #backoffMs: readonly number[];
  readonly #maxAttempts: number;
  readonly #periodicMs: number;
  readonly #now: () => number;
  #periodicTimer?: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(readonly deps: ContainerDrainDeps) {
    this.#backoffMs = deps.options?.backoffMs ?? DEFAULT_DRAIN_BACKOFF_MS;
    this.#maxAttempts = deps.options?.maxAttempts ?? DEFAULT_DRAIN_MAX_ATTEMPTS;
    this.#periodicMs = deps.options?.periodicIntervalMs ??
      DEFAULT_DRAIN_PERIODIC_MS;
    this.#now = deps.options?.now ?? Date.now;

    deps.runtime.bindDrainGuard({
      hasLiveDrain: (id) => this.hasLiveDrainForInstance(id),
    });

    this.#globalStops.push(
      deps.index.observe((entry, previous, delta) => {
        if (delta || this.#closed) return;
        const owner = entry.owner ?? deps.ownership.get(entry.id);
        if (!owner) return;
        const drain = this.#activeDrainForSourceSlot(owner);
        if (!drain) return;
        const statusChanged = entry.status !== previous?.status;
        const attentionDropped = previous !== undefined &&
          (entry.attention.permissions < previous.attention.permissions ||
            entry.attention.questions < previous.attention.questions);
        const updatedChanged = previous !== undefined &&
          entry.timeUpdated !== previous.timeUpdated;
        const deletionChanged = !!entry.deleted !== !!previous?.deleted;
        if (
          (statusChanged && entry.status === "idle") ||
          attentionDropped ||
          (updatedChanged && entry.status === "idle") ||
          deletionChanged
        ) {
          this.schedulePass(drain.id);
        }
      }),
    );

    if (deps.promptLedger) {
      this.#globalStops.push(
        deps.promptLedger.observeSettlement((sessionID) => {
          if (this.#closed) return;
          const owner = deps.ownership.get(sessionID);
          if (!owner) return;
          const drain = this.#activeDrainForSourceSlot(owner);
          if (drain) this.schedulePass(drain.id);
        }),
      );
    }

    if (deps.terminals) {
      this.#globalStops.push(
        deps.terminals.listen(() => {
          if (this.#closed) return;
          this.#scheduleAllActive();
        }),
      );
    }

    if (deps.forms) {
      this.#globalStops.push(
        deps.forms.listen(() => {
          if (this.#closed) return;
          this.#scheduleAllActive();
        }),
      );
    }

    this.#globalStops.push(
      deps.ownership.observeLateSourceActivity((fromInstance, sessionID) => {
        if (this.#closed) return;
        const drain = this.#latestDrainForSourceSlot(fromInstance);
        if (!drain) return;
        let sessions = this.#lateActivitySessions.get(drain.id);
        if (!sessions) {
          sessions = new Set<string>();
          this.#lateActivitySessions.set(drain.id, sessions);
        }
        if (sessions.has(sessionID)) return;
        sessions.add(sessionID);
        const warning = formatLateActivityWarning(sessions);
        if (warning) this.#recordWarning(drain.id, warning);
      }),
    );

    this.#globalStops.push(
      deps.ownership.observeForeignPublication(
        (fromInstance, ownerInstance) => {
          if (this.#closed) return;
          const drain = this.#activeDrainForSourceSlot(ownerInstance);
          if (!drain?.targetInstance) return;
          const onTarget = drain.targetInstance === fromInstance ||
            this.deps.runtime.profileInstances(drain.targetInstance).some(
              (slot) => slot.descriptor.id === fromInstance,
            );
          if (onTarget) this.schedulePass(drain.id);
        },
      ),
    );
  }

  listen(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(): void {
    if (this.#closed) return;
    for (const listener of this.#listeners) listener();
  }

  #recordWarning(drainID: string, warning: string): void {
    if (this.#warnings.get(drainID) === warning) return;
    this.#warnings.set(drainID, warning);
    const current = this.#metrics.get(drainID);
    if (current) {
      this.#metrics.set(drainID, { ...current, warning });
    }
    this.#notify();
  }

  #activeDrainForSourceSlot(slotID: string): ContainerDrainRecord | undefined {
    const direct = this.deps.store.activeForInstance(slotID);
    if (
      direct && direct.state === "active" && direct.sourceInstance === slotID
    ) {
      return direct;
    }
    for (const drain of this.deps.store.listIncomplete()) {
      if (drain.state !== "active") continue;
      if (
        this.deps.runtime.profileInstances(drain.sourceInstance).some((slot) =>
          slot.descriptor.id === slotID
        )
      ) {
        return drain;
      }
    }
    return undefined;
  }

  #latestDrainForSourceSlot(slotID: string): ContainerDrainRecord | undefined {
    const direct = this.deps.store.latestForInstance(slotID);
    if (direct && direct.sourceInstance === slotID) return direct;
    return this.#activeDrainForSourceSlot(slotID);
  }

  #scheduleAllActive(): void {
    for (const drain of this.deps.store.listIncomplete()) {
      if (drain.state === "active") this.schedulePass(drain.id);
    }
  }

  hasLiveDrainForInstance(instanceID: string): boolean {
    if (this.deps.store.activeForInstance(instanceID)) return true;
    const scope = this.deps.runtime.profileScope(instanceID);
    if (!scope) return false;
    const drain = this.deps.store.activeForScope(scope.kind, scope.id);
    if (!drain) return false;
    const matchesProfile = (profileID: string | null) =>
      profileID !== null &&
      this.deps.runtime.profileInstances(profileID).some((slot) =>
        slot.descriptor.id === instanceID
      );
    return matchesProfile(drain.sourceInstance) ||
      matchesProfile(drain.targetInstance);
  }

  hasLiveDrainForScope(scope: ExecutionScope): boolean {
    return !!this.deps.store.activeForScope(scope.kind, scope.id);
  }

  /** Live wire projection for Settings, OwnerIndicator, and footer lamps. */
  summaryFor(instanceID: string): ContainerDrainSummary | undefined {
    const active = this.deps.store.activeForInstance(instanceID);
    const record = active ?? (() => {
      const latest = this.deps.store.latestForInstance(instanceID);
      return latest?.state === "failed" ? latest : undefined;
    })();
    if (!record) return undefined;
    const role: "source" | "target" = record.sourceInstance === instanceID
      ? "source"
      : "target";
    const storedStates = this.deps.store.sessionStates(record.id);
    const movedFromStore = storedStates.filter((s) => s.state === "transferred")
      .length;
    const metrics = this.#metrics.get(record.id) ?? {
      ...emptyMetrics(),
      moved: movedFromStore,
      ...(this.#warnings.has(record.id)
        ? { warning: this.#warnings.get(record.id) }
        : {}),
    };
    return buildDrainSummary(record, role, metrics);
  }

  /** Start a staged next-generation upgrade for the scope's current managed container. */
  startUpgrade(
    sourceID: string,
    tx?: StoreWrite,
  ): { drainID: string; targetInstance?: string } {
    this.#stop.signal.throwIfAborted();
    if (sourceID === OTHER_CONTAINER_PROGRAM) {
      throw drainRejection(
        "container-legacy",
        "Legacy Other containers cannot run rolling upgrades.",
      );
    }
    const scope = this.deps.runtime.profileScope(sourceID);
    if (!scope) {
      throw drainRejection(
        "unknown-container",
        `Unknown container instance: ${sourceID}`,
      );
    }
    if (
      this.deps.runtime.isStaged(sourceID) ||
      !this.deps.runtime.isCurrent(sourceID)
    ) {
      throw drainRejection(
        "container-not-current",
        "Only the current container generation for this scope can start an upgrade.",
      );
    }
    if (
      this.hasLiveDrainForInstance(sourceID) ||
      this.hasLiveDrainForScope(scope)
    ) {
      throw drainRejection(
        "drain-active",
        "A container upgrade or drain is already in progress for this scope.",
      );
    }
    const drain = this.deps.store.createStarting({
      sourceInstance: sourceID,
      targetInstance: null,
      scopeKind: scope.kind,
      scopeID: scope.id,
    }, tx);
    const launch = () => {
      this.#metrics.set(drain.id, emptyMetrics());
      this.#notify();
      this.#launchUpgradeBootstrap(drain.id, sourceID);
    };
    if (tx) this.deps.store.db.afterCommit(tx, launch);
    else launch();
    return { drainID: drain.id };
  }

  /** Start or restart draining an older existingSessionsOnly profile into a current target. */
  startDrain(
    sourceID: string,
    explicitTargetID?: string,
    tx?: StoreWrite,
  ): { drainID: string; targetInstance: string } {
    this.#stop.signal.throwIfAborted();
    const scope = this.deps.runtime.profileScope(sourceID);
    if (!scope) {
      throw drainRejection(
        "unknown-container",
        `Unknown container instance: ${sourceID}`,
      );
    }
    if (this.deps.runtime.isStaged(sourceID)) {
      throw drainRejection(
        "container-staged",
        "Cannot drain a staged container profile.",
      );
    }
    if (this.deps.runtime.isCurrent(sourceID)) {
      throw drainRejection(
        "container-current",
        "Only an older existing-sessions-only container can be drained; use upgrade for the current container.",
      );
    }
    const currentTarget = this.deps.runtime.currentForScope(scope);
    const targetID = explicitTargetID ?? currentTarget;
    if (!targetID || !this.deps.runtime.knows(targetID)) {
      throw drainRejection(
        "unknown-container",
        "No target container is available for this scope.",
      );
    }
    if (targetID === sourceID) {
      throw drainRejection(
        "invalid-drain-target",
        "Drain source and target containers must differ.",
      );
    }
    if (this.deps.runtime.isStaged(targetID)) {
      throw drainRejection(
        "container-staged",
        "Cannot drain into a staged container profile.",
      );
    }
    if (targetID !== currentTarget) {
      throw drainRejection(
        "invalid-drain-target",
        "Drain target must be the current container generation for this scope.",
      );
    }
    if (
      this.hasLiveDrainForInstance(sourceID) ||
      this.hasLiveDrainForInstance(targetID) ||
      this.hasLiveDrainForScope(scope)
    ) {
      throw drainRejection(
        "drain-active",
        "A container upgrade or drain is already in progress for this scope.",
      );
    }
    const drain = this.deps.store.db.write((writeTx) => {
      const created = this.deps.store.createStarting({
        sourceInstance: sourceID,
        targetInstance: targetID,
        scopeKind: scope.kind,
        scopeID: scope.id,
      }, writeTx);
      return this.deps.store.activate(created.id, writeTx);
    }, tx);
    const start = () => {
      this.#metrics.set(drain.id, emptyMetrics());
      this.#attachDrainWatchers(drain.id, sourceID, targetID);
      this.#ensurePeriodicTimer();
      const targetRuntime = this.deps.instances.get(targetID);
      if (targetRuntime?.container?.status === "stopped") {
        void this.deps.runtime.start(targetID).catch((cause) => {
          if (!this.#closed && !isCancellation(cause)) {
            this.deps.diagnostic(
              "warn",
              `container drain target start (${targetID})`,
              cause,
            );
          }
        });
      }
      this.#notify();
      this.schedulePass(drain.id);
    };
    if (tx) this.deps.store.db.afterCommit(tx, start);
    else start();
    return { drainID: drain.id, targetInstance: targetID };
  }

  /** Cancel an active or starting drain, aborting any pre-commit transfer and cleaning up imported copies. */
  async cancelDrain(instanceID: string): Promise<true> {
    let drain = this.deps.store.activeForInstance(instanceID);
    if (!drain) {
      throw drainRejection(
        "no-active-drain",
        "No active container upgrade or drain for this container.",
      );
    }
    // Serialize cancellation with any in-flight promotion commit:
    // if promotion has already started, let it complete and activate first so
    // cancellation proceeds as an active-drain cancel and boot recovery stays intact.
    const promoting = this.#promoting.get(drain.id);
    if (promoting) {
      this.#pendingCancels.add(drain.id);
      try {
        await promoting.catch(() => {});
      } finally {
        this.#pendingCancels.delete(drain.id);
      }
      const refreshed = this.deps.store.get(drain.id);
      if (
        !refreshed ||
        (refreshed.state !== "starting" && refreshed.state !== "active")
      ) {
        if (
          refreshed?.targetInstance &&
          this.deps.runtime.isStaged(refreshed.targetInstance)
        ) {
          await this.#stopStagedIfNeeded(refreshed.targetInstance);
        }
        this.#notify();
        return true;
      }
      drain = refreshed;
    }

    const wasStarting = drain.state === "starting";
    this.#drainAborts.get(drain.id)?.abort(
      new DOMException("Container drain cancelled", "AbortError"),
    );
    this.deps.store.cancel(drain.id);
    this.#clearDrainRuntime(drain.id);
    this.#notify();

    await Promise.allSettled([
      this.#bootstraps.get(drain.id),
      this.#runningPasses.get(drain.id),
    ]);

    // Re-read to get any targetInstance recorded right before cancellation.
    const latest = this.deps.store.get(drain.id);
    const targetID = latest?.targetInstance ?? drain.targetInstance;
    if (targetID) {
      if (wasStarting && this.deps.runtime.isStaged(targetID)) {
        await this.deps.runtime.stopInstance(targetID, { allowDraining: true })
          .catch((cause) => {
            if (!this.#closed && !isCancellation(cause)) {
              this.deps.diagnostic(
                "warn",
                `stop cancelled staged profile (${targetID})`,
                cause,
              );
            }
          });
      }
      const importedSet = new Set<string>(
        this.deps.store.sessionStates(drain.id)
          .filter((row) =>
            row.state === "imported" &&
            !this.#cleanedImports.has(`${drain.id}\n${row.sessionID}`)
          )
          .map((row) => row.sessionID),
      );
      const deferredForTarget = this.#deferredCleanup.get(targetID);
      if (deferredForTarget) {
        for (const [sessionID, drainIDs] of deferredForTarget) {
          if (
            drainIDs.has(drain.id) &&
            this.deps.ownership.store.get(sessionID) !== targetID &&
            this.deps.ownership.get(sessionID) !== targetID
          ) {
            importedSet.add(sessionID);
            // Re-persist durable 'imported' record so unremoved copies survive restart.
            this.deps.store.setSessionState(drain.id, sessionID, "imported");
          }
        }
      }
      const imported = [...importedSet];
      if (imported.length) {
        await this.#cleanupUnownedTargetCopies(
          drain.id,
          targetID,
          imported,
          true,
        );
      }
      if (wasStarting && this.deps.runtime.isStaged(targetID)) {
        this.deps.runtime.refreshPlacement();
      } else {
        const refreshed = this.deps.store.get(drain.id);
        if (refreshed) await this.#reconcileCancelledEmptyTarget(refreshed);
      }
    }
    this.#notify();
    return true;
  }

  /** Two-arm boot recovery plus OwnershipMap quiet-set rebuild from durable drain rows. */
  async resume(): Promise<void> {
    this.#stop.signal.throwIfAborted();
    // 1. Rebuild persistent quiet sets on OwnershipMap before adapters emit late events.
    const transferredBySource = new Map<string, string[]>();
    for (
      const { sourceInstance, sessionID } of this.deps.store
        .listTransferredSessions()
    ) {
      let list = transferredBySource.get(sourceInstance);
      if (!list) transferredBySource.set(sourceInstance, list = []);
      list.push(sessionID);
    }
    for (const [sourceInstance, ids] of transferredBySource) {
      const slotIDs = new Set<string>([sourceInstance]);
      for (const slot of this.deps.runtime.profileInstances(sourceInstance)) {
        slotIDs.add(slot.descriptor.id);
      }
      if (this.deps.profileInstances) {
        for (
          const slotID of this.deps.profileInstances.slotsFor(sourceInstance)
            .values()
        ) {
          slotIDs.add(slotID);
        }
      }
      for (const slotID of slotIDs) {
        this.deps.ownership.markQuietTransferred(slotID, ids);
      }
    }

    const pendingByTarget = new Map<string, string[]>();
    for (
      const { targetInstance, sessionID } of this.deps.store
        .listPendingImportSessions()
    ) {
      let list = pendingByTarget.get(targetInstance);
      if (!list) pendingByTarget.set(targetInstance, list = []);
      list.push(sessionID);
    }
    for (const [targetInstance, ids] of pendingByTarget) {
      this.deps.ownership.markQuietPendingImport(targetInstance, ids);
    }

    // 2. Recover incomplete drains (both starting arms + active drains).
    const liveTargets = new Set<string>();
    const incomplete = this.deps.store.listIncomplete();
    for (const drain of incomplete) {
      if (drain.state === "starting") {
        const targetID = drain.targetInstance;
        const promoted = targetID !== null &&
          this.deps.runtime.knows(targetID) &&
          !this.deps.runtime.isStaged(targetID);
        if (promoted) {
          // Arm 1: target was already promoted before crash -> roll forward to active.
          // Credential seeding precedes promotion; a live target needs no replay.
          this.#copyProjectPermissions(drain.sourceInstance, targetID);
          this.deps.store.activate(drain.id);
          this.deps.runtime.refreshPlacement();
          liveTargets.add(targetID);
          this.#attachDrainWatchers(drain.id, drain.sourceInstance, targetID);
          this.#ensurePeriodicTimer();
          this.schedulePass(drain.id);
        } else {
          // Arm 2: interrupted before promotion -> mark failed, keep staged profile stopped & excluded.
          this.deps.store.fail(
            drain.id,
            "Container upgrade was interrupted before promotion",
          );
          if (targetID && this.deps.runtime.knows(targetID)) {
            await this.#stopStagedIfNeeded(targetID);
          }
        }
      } else if (drain.state === "active" && drain.targetInstance) {
        this.deps.store.resetFailedSessions(drain.id);
        liveTargets.add(drain.targetInstance);
        this.#attachDrainWatchers(
          drain.id,
          drain.sourceInstance,
          drain.targetInstance,
        );
        this.#ensurePeriodicTimer();
        this.schedulePass(drain.id);
      }
    }

    // 3. Stop any orphan staged profiles with no live drain.
    for (const staged of this.deps.runtime.stagedProfiles()) {
      if (!liveTargets.has(staged.id)) {
        await this.#stopStagedIfNeeded(staged.id);
      }
    }

    // 4. Retry durable pending target-copy cleanups from cancelled/failed drains.
    const pendingCleanups = new Map<
      string,
      { drainID: string; targetInstance: string; ids: string[] }
    >();
    for (
      const { drainID, targetInstance, sessionID } of this.deps.store
        .listPendingImportCleanups()
    ) {
      const key = `${drainID}\n${targetInstance}`;
      let entry = pendingCleanups.get(key);
      if (!entry) {
        entry = { drainID, targetInstance, ids: [] };
        pendingCleanups.set(key, entry);
      }
      entry.ids.push(sessionID);
    }
    for (const { drainID, targetInstance, ids } of pendingCleanups.values()) {
      await this.#cleanupUnownedTargetCopies(
        drainID,
        targetInstance,
        ids,
        true,
      );
    }

    // 5. Reconcile cancelled drains whose unused target has 0 live sessions so
    // the active source is restored (existingSessionsOnly = false) and the empty
    // target container is demoted and stopped.
    for (const cancelled of this.deps.store.listCancelled()) {
      await this.#reconcileCancelledEmptyTarget(cancelled);
    }

    this.#notify();
  }

  /** Wait until all in-flight upgrade bootstraps and drain passes have settled. */
  async waitForIdle(drainID?: string): Promise<void> {
    for (;;) {
      const pending: Promise<unknown>[] = [];
      if (drainID) {
        const bootstrap = this.#bootstraps.get(drainID);
        const pass = this.#runningPasses.get(drainID);
        if (bootstrap) pending.push(bootstrap);
        if (pass) pending.push(pass);
      } else {
        pending.push(
          ...this.#bootstraps.values(),
          ...this.#runningPasses.values(),
        );
      }
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  #clearRetryTimers(): void {
    for (const timer of this.#retryTimers.values()) clearTimeout(timer);
    this.#retryTimers.clear();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stop.abort(
      new DOMException("Drain coordinator closed", "AbortError"),
    );
    if (this.#periodicTimer !== undefined) {
      clearInterval(this.#periodicTimer);
      this.#periodicTimer = undefined;
    }
    this.#clearRetryTimers();
    for (const controller of this.#drainAborts.values()) {
      controller.abort(this.#stop.signal.reason);
    }
    this.#drainAborts.clear();
    for (const stops of this.#drainWatchers.values()) {
      for (const stop of stops) stop();
    }
    this.#drainWatchers.clear();
    for (const stop of this.#deferredCleanupStops.values()) stop();
    this.#deferredCleanupStops.clear();
    this.#deferredCleanup.clear();
    for (const stop of this.#globalStops) stop();
    this.#globalStops.length = 0;
    await Promise.allSettled([
      ...this.#bootstraps.values(),
      ...this.#runningPasses.values(),
    ]);
    // Defensively clear any retry timer armed while in-flight passes unwound.
    this.#clearRetryTimers();
    this.#listeners.clear();
  }

  #drainController(drainID: string): AbortController {
    let controller = this.#drainAborts.get(drainID);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.#drainAborts.set(drainID, controller);
    }
    return controller;
  }

  #clearDrainRuntime(drainID: string): void {
    this.#dirtyPasses.delete(drainID);
    const watchers = this.#drainWatchers.get(drainID);
    if (watchers) {
      for (const stop of watchers) stop();
      this.#drainWatchers.delete(drainID);
    }
    for (const [key, timer] of this.#retryTimers) {
      if (key.startsWith(`${drainID}\n`)) {
        clearTimeout(timer);
        this.#retryTimers.delete(key);
        this.#retryAfter.delete(key);
      }
    }
    this.#drainAborts.delete(drainID);
    this.#retireInventoryAttempts.delete(drainID);
    this.#lateActivitySessions.delete(drainID);
    this.#maybeStopPeriodicTimer();
  }

  #ensurePeriodicTimer(): void {
    if (this.#periodicTimer !== undefined || this.#closed) return;
    if (this.#periodicMs <= 0) return;
    this.#periodicTimer = setInterval(() => {
      if (this.#closed) return;
      const incomplete = this.deps.store.listIncomplete().filter((d) =>
        d.state === "active"
      );
      if (!incomplete.length) {
        this.#maybeStopPeriodicTimer();
        return;
      }
      for (const drain of incomplete) this.schedulePass(drain.id);
    }, this.#periodicMs);
  }

  #maybeStopPeriodicTimer(): void {
    if (this.#periodicTimer === undefined) return;
    const hasActive = this.deps.store.listIncomplete().some((d) =>
      d.state === "active"
    );
    if (!hasActive) {
      clearInterval(this.#periodicTimer);
      this.#periodicTimer = undefined;
    }
  }

  #attachDrainWatchers(
    drainID: string,
    sourceID: string,
    targetID: string,
  ): void {
    const existing = this.#drainWatchers.get(drainID);
    if (existing) {
      for (const stop of existing) stop();
    }
    const stops: (() => void)[] = [];
    const watched = new Set<InstanceRuntime>();
    const watchServing = (slot: InstanceRuntime | undefined) => {
      if (!slot || watched.has(slot)) return;
      watched.add(slot);
      stops.push(slot.onServingChange((serving) => {
        if (serving && !this.#closed) this.schedulePass(drainID);
      }));
    };
    const targetRuntime = this.deps.instances.get(targetID);
    const sourceRuntime = this.deps.instances.get(sourceID);
    watchServing(targetRuntime);
    watchServing(sourceRuntime);
    for (const slot of this.deps.runtime.profileInstances(targetID)) {
      watchServing(slot);
    }
    for (const slot of this.deps.runtime.profileInstances(sourceID)) {
      watchServing(slot);
    }
    if (targetRuntime) {
      const providers = targetRuntime.harness.capabilities.providers;
      if (providers?.observe) {
        stops.push(providers.observe(() => {
          if (!this.#closed) {
            this.#staleCatalogTargets.add(targetID);
            this.schedulePass(drainID);
          }
        }));
      }
    }
    this.#drainWatchers.set(drainID, stops);
  }

  async #reconcileCancelledEmptyTarget(
    drain: ContainerDrainRecord,
  ): Promise<boolean> {
    if (this.#closed || drain.state !== "cancelled" || !drain.targetInstance) {
      return false;
    }
    const sourceID = drain.sourceInstance;
    const targetID = drain.targetInstance;
    const sourceKnown = this.deps.runtime.knows(sourceID);
    const targetKnown = this.deps.runtime.knows(targetID);
    const sourceScope = sourceKnown
      ? this.deps.runtime.profileScope(sourceID)
      : undefined;
    const targetScope = targetKnown
      ? this.deps.runtime.profileScope(targetID)
      : undefined;
    const sameScope = sourceScope !== undefined && targetScope !== undefined &&
      sourceScope.kind === targetScope.kind &&
      sourceScope.id === targetScope.id;
    const targetSlotIDs = new Set<string>([targetID]);
    const targetSlots = this.deps.runtime.profileInstances(targetID);
    for (const slot of targetSlots) targetSlotIDs.add(slot.descriptor.id);
    if (this.deps.profileInstances) {
      for (
        const slotID of this.deps.profileInstances.slotsFor(targetID).values()
      ) {
        targetSlotIDs.add(slotID);
      }
    }
    let targetLiveSessions = 0;
    for (const slotID of targetSlotIDs) {
      targetLiveSessions += this.#liveOwnedSessions(slotID).length;
    }
    const targetHasActiveEffect = targetSlots.some((slot) =>
      slot.hasActiveEffect()
    );
    const targetOpenPtys = this.#openContainerPtysForProfile(targetID).length;
    const hasPendingImports = this.deps.store.sessionStates(drain.id).some(
      (row) => row.state === "imported",
    );
    const latest = this.deps.store.latestForInstance(targetID);
    const hasLiveDrain =
      (sourceScope ? this.hasLiveDrainForScope(sourceScope) : false) ||
      this.hasLiveDrainForInstance(sourceID) ||
      this.hasLiveDrainForInstance(targetID);

    const shouldReconcile = sameScope && canReconcileCancelledEmptyTarget({
      drainState: drain.state,
      sourceKnown,
      targetKnown,
      sourceStaged: this.deps.runtime.isStaged(sourceID),
      targetStaged: this.deps.runtime.isStaged(targetID),
      targetIsCurrent: this.deps.runtime.isCurrent(targetID),
      sourceIsPreviousCurrent:
        this.deps.runtime.previousCurrentForScope(sourceScope, targetID) ===
          sourceID,
      isLatestDrainForTarget: latest?.id === drain.id,
      hasLiveDrain,
      targetLiveSessions,
      targetHasActiveEffect,
      targetOpenPtys,
      hasPendingImports,
    });
    if (!shouldReconcile) return false;

    try {
      await this.deps.runtime.demoteProfile(targetID);
    } catch (cause) {
      if (!this.#closed && !isCancellation(cause)) {
        this.deps.diagnostic(
          "warn",
          `demote cancelled empty target (${targetID})`,
          cause,
        );
      }
      return false;
    }
    await this.#stopStagedIfNeeded(targetID);
    return true;
  }

  async #stopStagedIfNeeded(id: string): Promise<void> {
    const status = this.deps.runtime.statusFor(id);
    if (status === "stopped" || status === undefined) return;
    await this.deps.runtime.stopInstance(id, { allowDraining: true }).catch(
      (cause) => {
        if (!this.#closed && !isCancellation(cause)) {
          this.deps.diagnostic("warn", `stop staged profile (${id})`, cause);
        }
      },
    );
  }

  #copyProjectPermissions(sourceID: string, targetID: string): void {
    const permissions = this.deps.permissions;
    if (!permissions) return;
    permissions.copyInstanceProjects(sourceID, targetID);
    const copiedPairs = new Set<string>([`${sourceID}\n${targetID}`]);
    if (this.deps.profileInstances) {
      const sourceSlots = this.deps.profileInstances.slotsFor(sourceID);
      const targetSlots = this.deps.profileInstances.slotsFor(targetID);
      for (const [slot, sourceSlotID] of sourceSlots) {
        const targetSlotID = targetSlots.get(slot);
        if (!targetSlotID) continue;
        const pair = `${sourceSlotID}\n${targetSlotID}`;
        if (copiedPairs.has(pair)) continue;
        copiedPairs.add(pair);
        permissions.copyInstanceProjects(sourceSlotID, targetSlotID);
      }
    }
    const sourceRuntimes = this.deps.runtime.profileInstances(sourceID);
    const targetRuntimes = this.deps.runtime.profileInstances(targetID);
    for (const sourceSlot of sourceRuntimes) {
      if (sourceSlot.descriptor.id === sourceID) continue;
      const targetSlot = targetRuntimes.find((candidate) =>
        candidate.descriptor.id !== targetID &&
        candidate.descriptor.kind === sourceSlot.descriptor.kind
      );
      if (!targetSlot) continue;
      const pair = `${sourceSlot.descriptor.id}\n${targetSlot.descriptor.id}`;
      if (copiedPairs.has(pair)) continue;
      copiedPairs.add(pair);
      permissions.copyInstanceProjects(
        sourceSlot.descriptor.id,
        targetSlot.descriptor.id,
      );
    }
  }

  async #seedUpgradeCredentials(
    sourceID: string,
    targetID: string,
    signal: AbortSignal,
  ): Promise<void> {
    const targets = this.deps.runtime.profileInstances(targetID);
    try {
      for (const source of this.deps.runtime.profileInstances(sourceID)) {
        const from = source.harness.capabilities.sessionTransfer;
        if (!from?.exportCredentials) continue;
        const target = targets.find((candidate) =>
          candidate.descriptor.kind === source.descriptor.kind
        );
        const to = target?.harness.capabilities.sessionTransfer;
        if (!to?.importCredentials) continue;
        signal.throwIfAborted();
        const { payload } = await from.exportCredentials({}, signal);
        signal.throwIfAborted();
        if (payload !== undefined) {
          await to.importCredentials({ payload }, signal);
        }
      }
    } catch {
      signal.throwIfAborted();
      throw new Error(
        "Could not transfer provider credentials before promoting the container",
      );
    }
  }

  #launchUpgradeBootstrap(drainID: string, sourceID: string): void {
    const controller = this.#drainController(drainID);
    const signal = AbortSignal.any([this.#stop.signal, controller.signal]);
    const work = Promise.resolve().then(async () => {
      let targetID: string | undefined;
      try {
        signal.throwIfAborted();
        targetID = await this.deps.runtime.createStagedUpgradeProfile(sourceID);
        if (
          signal.aborted || this.deps.store.get(drainID)?.state !== "starting"
        ) {
          await this.#stopStagedIfNeeded(targetID);
          return;
        }
        this.deps.store.setTarget(drainID, targetID);
        this.#notify();

        await this.deps.runtime.start(targetID);
        if (
          signal.aborted || this.deps.store.get(drainID)?.state !== "starting"
        ) {
          await this.#stopStagedIfNeeded(targetID);
          return;
        }

        this.#copyProjectPermissions(sourceID, targetID);
        await this.#seedUpgradeCredentials(sourceID, targetID, signal);
        if (
          signal.aborted || this.#pendingCancels.has(drainID) ||
          this.deps.store.get(drainID)?.state !== "starting"
        ) {
          await this.#stopStagedIfNeeded(targetID);
          return;
        }

        const promoteWork = (async () => {
          await this.deps.runtime.promoteStagedProfile(targetID!);
          // Once promoted, target may immediately accept new sessions; transition to active
          // before releasing #promoting so any concurrent cancel handles it as an active-drain cancel.
          if (this.deps.store.get(drainID)?.state === "starting") {
            this.deps.store.activate(drainID);
            if (!this.#pendingCancels.has(drainID)) {
              this.#attachDrainWatchers(drainID, sourceID, targetID!);
              this.#ensurePeriodicTimer();
              this.#notify();
              this.schedulePass(drainID);
            } else {
              this.#notify();
            }
          }
        })();
        this.#promoting.set(drainID, promoteWork);
        try {
          await promoteWork;
        } finally {
          if (this.#promoting.get(drainID) === promoteWork) {
            this.#promoting.delete(drainID);
          }
        }
      } catch (cause) {
        // On process shutdown, leave the starting row intact for boot recovery.
        if (this.#closed) return;
        const current = this.deps.store.get(drainID);
        if (
          controller.signal.aborted || this.#pendingCancels.has(drainID) ||
          current?.state === "cancelled"
        ) {
          if (targetID && this.deps.runtime.isStaged(targetID)) {
            await this.#stopStagedIfNeeded(targetID);
          }
          return;
        }
        if (current?.state === "starting") {
          this.deps.store.fail(drainID, errorMessage(cause));
        }
        if (targetID && this.deps.runtime.isStaged(targetID)) {
          await this.#stopStagedIfNeeded(targetID);
        }
        this.deps.diagnostic("warn", `container upgrade (${sourceID})`, cause);
        this.#notify();
      }
    }).finally(() => {
      if (this.#bootstraps.get(drainID) === work) {
        this.#bootstraps.delete(drainID);
      }
    });
    this.#bootstraps.set(drainID, work);
  }

  /** Queue a serialized drain pass for `drainID`, coalescing concurrent triggers. */
  schedulePass(drainID: string): void {
    if (this.#closed) return;
    if (this.#runningPasses.has(drainID)) {
      this.#dirtyPasses.add(drainID);
      return;
    }
    const work = Promise.resolve().then(() => this.#runPass(drainID)).catch(
      (cause) => {
        if (!this.#closed && !isCancellation(cause)) {
          this.deps.diagnostic(
            "warn",
            `container drain pass (${drainID})`,
            cause,
          );
        }
      },
    ).finally(() => {
      if (this.#runningPasses.get(drainID) === work) {
        this.#runningPasses.delete(drainID);
      }
      if (this.#dirtyPasses.delete(drainID) && !this.#closed) {
        const latest = this.deps.store.get(drainID);
        if (latest?.state === "active") this.schedulePass(drainID);
      }
    });
    this.#runningPasses.set(drainID, work);
  }

  #liveOwnedSessions(slotID: string): string[] {
    return this.deps.ownership.store.listByInstance(slotID).filter((id) =>
      !this.deps.directory.isDeletedOrMissing({
        instanceID: slotID,
        sessionID: id,
      }) &&
      !this.deps.index.getMetadata(id)?.deleted
    );
  }

  #openContainerPtysForProfile(
    sourceProfileID: string,
  ): readonly { session: string; dir: string; instance?: string }[] {
    const processes = this.deps.terminals?.processes ?? [];
    if (!processes.length) return [];
    const slotIDs = new Set(
      this.deps.runtime.profileInstances(sourceProfileID).map((slot) =>
        slot.descriptor.id
      ),
    );
    slotIDs.add(sourceProfileID);
    const open: { session: string; dir: string; instance?: string }[] = [];
    for (const process of processes) {
      if (process.lifecycle.status !== "running") continue;
      const owner = terminalOwner(process.group_id);
      if (!owner || owner.target !== "container") continue;
      if (owner.instance && !slotIDs.has(owner.instance)) continue;
      if (!owner.instance) {
        const sessionOwner = this.deps.ownership.get(owner.session);
        if (!sessionOwner || !slotIDs.has(sessionOwner)) continue;
      }
      open.push({
        session: owner.session,
        dir: owner.dir,
        instance: owner.instance,
      });
    }
    return open;
  }

  #otkQuiescence(
    sourceRuntime: InstanceRuntime,
    sourceProfileID: string,
    sessionID: string,
    directory: string,
  ): { state: "idle" | "busy" | "blocked"; reason?: string } {
    const meta = this.deps.index.getMetadata(sessionID);
    if (meta) {
      if (meta.status !== "idle") {
        return { state: "busy", reason: "Session is busy" };
      }
      if (meta.attention.permissions > 0 || meta.attention.questions > 0) {
        return {
          state: "busy",
          reason: "Session has pending user attention",
        };
      }
    }
    if (this.deps.forms?.hasPendingForSession(sessionID)) {
      return { state: "busy", reason: "Session has a pending form" };
    }
    if (this.deps.promptLedger?.hasPending(sessionID)) {
      return { state: "busy", reason: "Session has a queued prompt" };
    }
    if (this.deps.requests?.hasUnsettledForSession(sessionID)) {
      return {
        state: "busy",
        reason: "Session has an unsettled request",
      };
    }
    if (sourceRuntime.hasActiveEffect(sessionID)) {
      return { state: "busy", reason: "Session has an active effect" };
    }
    const openPtys = this.#openContainerPtysForProfile(sourceProfileID);
    if (
      openPtys.some((pty) =>
        pty.session === sessionID || (directory !== "" && pty.dir === directory)
      )
    ) {
      return { state: "blocked", reason: "Open terminal in container" };
    }
    return { state: "idle" };
  }

  #scheduleTreeRetry(
    drainID: string,
    rootID: string,
    attempt: number,
  ): void {
    if (this.#closed) return;
    const key = `${drainID}\n${rootID}`;
    const delay = drainBackoffMs(attempt, this.#backoffMs);
    this.#retryAfter.set(key, this.#now() + delay);
    const existing = this.#retryTimers.get(key);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(key);
      this.#retryAfter.delete(key);
      if (!this.#closed) this.schedulePass(drainID);
    }, delay);
    this.#retryTimers.set(key, timer);
  }

  async #withSessionLock<T>(
    ids: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const ordered = [...new Set(ids)].filter(Boolean).sort();
    if (!ordered.length) return await fn();
    const releases: (() => void)[] = [];
    for (const id of ordered) {
      const prev = this.#sessionLocks.get(id) ?? Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      const tail = prev.then(() => promise);
      this.#sessionLocks.set(id, tail);
      releases.push(() => {
        resolve();
        if (this.#sessionLocks.get(id) === tail) {
          this.#sessionLocks.delete(id);
        }
      });
      await prev;
    }
    try {
      return await fn();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  #pruneDeferredCleanup(
    targetID: string,
    sessionIDs: readonly string[],
    drainID?: string,
  ): void {
    const deferred = this.#deferredCleanup.get(targetID);
    if (!deferred) return;
    for (const sessionID of sessionIDs) {
      if (drainID) {
        const drains = deferred.get(sessionID);
        if (drains) {
          drains.delete(drainID);
          if (!drains.size) deferred.delete(sessionID);
        }
      } else {
        deferred.delete(sessionID);
      }
    }
    if (!deferred.size) {
      this.#deferredCleanup.delete(targetID);
      const stop = this.#deferredCleanupStops.get(targetID);
      if (stop) {
        stop();
        this.#deferredCleanupStops.delete(targetID);
      }
    }
  }

  async #cleanupUnownedTargetCopies(
    drainID: string,
    targetID: string,
    sessionIDs: readonly string[],
    deferIfUnavailable: boolean,
    options: { acquireLock?: boolean } = {},
  ): Promise<void> {
    const unique = [...new Set(sessionIDs)].reverse();
    if (!unique.length) return;
    const acquireLock = options.acquireLock ?? true;
    const targetRuntime = this.deps.instances.get(targetID);
    const transfer = targetRuntime?.harness.capabilities.sessionTransfer;
    const remaining: string[] = [];

    for (const sessionID of unique) {
      const cleanOne = async () => {
        // Confirm against current durable ownership before deleting any copy on target.
        const ownedByTarget =
          this.deps.ownership.store.get(sessionID) === targetID ||
          this.deps.ownership.get(sessionID) === targetID;
        if (ownedByTarget) {
          this.deps.store.clearImportedSession(drainID, sessionID);
          this.#cleanedImports.add(`${drainID}\n${sessionID}`);
          this.deps.ownership.clearQuietPendingImport(targetID, [sessionID]);
          this.#pruneDeferredCleanup(targetID, [sessionID]);
          return;
        }
        if (targetRuntime?.serving && transfer) {
          try {
            await transfer.removeUnownedCopy({ sessionID }, this.#stop.signal);
            this.deps.store.clearImportedSession(drainID, sessionID);
            this.#cleanedImports.add(`${drainID}\n${sessionID}`);
            this.deps.ownership.clearQuietPendingImport(targetID, [sessionID]);
            this.#pruneDeferredCleanup(targetID, [sessionID], drainID);
          } catch (cause) {
            if (this.#closed) return;
            remaining.push(sessionID);
            this.deps.diagnostic(
              "warn",
              `cleanup imported copy (${targetID}/${sessionID})`,
              cause,
            );
          }
        } else {
          remaining.push(sessionID);
        }
      };
      if (acquireLock) await this.#withSessionLock([sessionID], cleanOne);
      else await cleanOne();
      if (this.#closed) return;
    }

    if (!remaining.length) {
      if (!this.#closed) {
        const drain = this.deps.store.get(drainID);
        if (drain?.state === "cancelled") {
          void this.#reconcileCancelledEmptyTarget(drain);
        }
      }
      return;
    }
    if (!deferIfUnavailable) return;
    let deferred = this.#deferredCleanup.get(targetID);
    if (!deferred) this.#deferredCleanup.set(targetID, deferred = new Map());
    for (const id of remaining) {
      let drains = deferred.get(id);
      if (!drains) deferred.set(id, drains = new Set());
      drains.add(drainID);
    }
    if (targetRuntime && !this.#deferredCleanupStops.has(targetID)) {
      const stop = targetRuntime.onServingChange((serving) => {
        if (!serving || this.#closed) return;
        const current = this.#deferredCleanup.get(targetID);
        if (!current || !current.size) {
          stop();
          this.#deferredCleanupStops.delete(targetID);
          return;
        }
        const byDrain = new Map<string, string[]>();
        for (const [sessionID, drainIDs] of current) {
          for (const dID of drainIDs) {
            let list = byDrain.get(dID);
            if (!list) byDrain.set(dID, list = []);
            list.push(sessionID);
          }
        }
        this.#deferredCleanup.delete(targetID);
        stop();
        this.#deferredCleanupStops.delete(targetID);
        for (const [dID, ids] of byDrain) {
          void this.#cleanupUnownedTargetCopies(dID, targetID, ids, true);
        }
      });
      this.#deferredCleanupStops.set(targetID, stop);
    }
  }

  async #verifyPostCommitSourceWitness(
    drainID: string,
    sourceTransfer: SessionTransferCapability,
    treeIDs: readonly string[],
    expected: ReadonlyMap<string, SessionTransferWitness>,
  ): Promise<void> {
    if (this.#closed) return;
    for (const sessionID of treeIDs) {
      try {
        const after = await sourceTransfer.quiescence(
          { sessionID },
          this.#stop.signal,
        );
        const before = expected.get(sessionID);
        if (before && !witnessMatches(after.witness, before)) {
          this.#recordWarning(
            drainID,
            `Late source activity detected for session ${sessionID} after transfer`,
          );
          return;
        }
      } catch {
        // Source may have stopped or retired; post-commit check is best-effort.
        return;
      }
    }
  }

  #publishMetrics(drainID: string, next: DrainLiveMetrics): void {
    const withWarning: DrainLiveMetrics = this.#warnings.has(drainID)
      ? { ...next, warning: this.#warnings.get(drainID) }
      : next;
    const prev = this.#metrics.get(drainID);
    if (prev && JSON.stringify(prev) === JSON.stringify(withWarning)) return;
    this.#metrics.set(drainID, withWarning);
    this.#notify();
  }

  async #runPass(drainID: string): Promise<void> {
    const drain = this.deps.store.get(drainID);
    if (!drain || drain.state !== "active" || !drain.targetInstance) {
      this.#clearDrainRuntime(drainID);
      return;
    }
    const sourceID = drain.sourceInstance;
    const targetID = drain.targetInstance;
    const controller = this.#drainController(drainID);
    const signal = AbortSignal.any([this.#stop.signal, controller.signal]);
    if (signal.aborted) return;

    const sourceRuntime = this.deps.instances.get(sourceID);
    const targetRuntime = this.deps.instances.get(targetID);
    const sourceSlots = this.deps.runtime.profileInstances(sourceID);
    const effectiveSourceSlots = sourceSlots.length
      ? sourceSlots
      : sourceRuntime
      ? [sourceRuntime]
      : [];

    const existingStates = new Map(
      this.deps.store.sessionStates(drainID).map((row) => [row.sessionID, row]),
    );
    const countMoved = () =>
      this.deps.store.sessionStates(drainID).filter((row) =>
        row.state === "transferred"
      ).length;

    if (!sourceRuntime || !targetRuntime) {
      this.#publishMetrics(drainID, {
        moved: countMoved(),
        busy: 0,
        blocked: 0,
        remaining: this.#liveOwnedSessions(sourceID).length,
        missingModels: [],
      });
      return;
    }

    if (!sourceRuntime.serving || !targetRuntime.serving) {
      let remaining = 0;
      for (const slot of effectiveSourceSlots) {
        remaining += this.#liveOwnedSessions(slot.descriptor.id).length;
      }
      this.#publishMetrics(drainID, {
        moved: countMoved(),
        busy: 0,
        blocked: 0,
        remaining,
        missingModels: [],
      });
      return;
    }

    const sourceTransfer = sourceRuntime.harness.capabilities.sessionTransfer;
    const targetTransfer = targetRuntime.harness.capabilities.sessionTransfer;
    if (!sourceTransfer || !targetTransfer) {
      const remaining = this.#liveOwnedSessions(sourceID).length;
      this.#publishMetrics(drainID, {
        moved: countMoved(),
        busy: 0,
        blocked: remaining,
        remaining,
        missingModels: [],
        blockedReason: "Container adapter does not support session transfer",
      });
      return;
    }

    // 1. Authoritative enumeration on primary source slot + unclaimed native discovery.
    const nativeList = await sourceTransfer.listNativeSessions({}, signal);
    signal.throwIfAborted();
    const nativeByID = new Map<string, NativeSessionSummary>();
    const nativeChildren = new Map<string, string[]>();
    const sourceAdmission = this.deps.ownership.scope(
      sourceRuntime.publication(),
    );
    let claimedUnclaimed = false;
    for (const item of nativeList.items) {
      nativeByID.set(item.id, item);
      if (item.parentID) {
        let children = nativeChildren.get(item.parentID);
        if (!children) nativeChildren.set(item.parentID, children = []);
        children.push(item.id);
      }
      if (this.deps.ownership.get(item.id) === undefined) {
        if (sourceAdmission.claim(item.id, item.parentID)) {
          claimedUnclaimed = true;
        }
      }
    }
    if (claimedUnclaimed) {
      // Re-evaluate next pass once newly claimed sessions settle.
      this.#dirtyPasses.add(drainID);
      return;
    }

    // Also claim any unclaimed sessions on secondary slots if they expose transfer enumeration.
    let secondaryRemaining = 0;
    for (const slot of effectiveSourceSlots) {
      if (slot.descriptor.id === sourceID) continue;
      const slotTransfer = slot.harness.capabilities.sessionTransfer;
      if (slotTransfer && slot.serving) {
        const slotNative = await slotTransfer.listNativeSessions({}, signal)
          .catch(() => ({ items: [] as readonly NativeSessionSummary[] }));
        const slotAdmission = this.deps.ownership.scope(slot.publication());
        for (const item of slotNative.items) {
          if (this.deps.ownership.get(item.id) === undefined) {
            if (slotAdmission.claim(item.id, item.parentID)) {
              claimedUnclaimed = true;
            }
          }
        }
      }
      secondaryRemaining += this.#liveOwnedSessions(slot.descriptor.id).length;
    }
    if (claimedUnclaimed) {
      this.#dirtyPasses.add(drainID);
      return;
    }

    const ownedPrimary = this.#liveOwnedSessions(sourceID);

    // 2. Group primary owned sessions into disjoint root trees.
    const parentOf = (id: string) =>
      nativeByID.get(id)?.parentID ?? this.deps.index.getMetadata(id)?.parentID;
    const roots = new Map<string, Set<string>>();
    for (const id of ownedPrimary) {
      const rootID = findRootSessionID(id, parentOf);
      let group = roots.get(rootID);
      if (!group) roots.set(rootID, group = new Set());
      group.add(id);
    }

    // Per-pass target catalog cache keyed by directory.
    // Refresh target's model catalog if provider credentials changed since last pass.
    const refreshTargetCatalog = this.#staleCatalogTargets.delete(targetID);
    const catalogCache = new Map<
      string,
      readonly AvailableModelEntry[] | undefined
    >();
    const readTargetCatalog = async (
      directory: string,
    ): Promise<readonly AvailableModelEntry[] | undefined> => {
      if (catalogCache.has(directory)) return catalogCache.get(directory);
      try {
        if (refreshTargetCatalog) {
          await targetRuntime.harness.capabilities.catalogs?.refresh(
            directory,
            signal,
            ["models"],
          );
        }
        const result = await targetTransfer.availableModels(
          { directory },
          signal,
        );
        catalogCache.set(directory, result.items);
        return result.items;
      } catch (cause) {
        if (signal.aborted) throw cause;
        catalogCache.set(directory, undefined);
        return undefined;
      }
    };
    const sourceCatalogCache = new Map<
      string,
      readonly AvailableModelEntry[] | undefined
    >();
    const readSourceCatalog = async (
      directory: string,
    ): Promise<readonly AvailableModelEntry[] | undefined> => {
      if (sourceCatalogCache.has(directory)) {
        return sourceCatalogCache.get(directory);
      }
      try {
        const result = await sourceTransfer.availableModels(
          { directory },
          signal,
        );
        sourceCatalogCache.set(directory, result.items);
        return result.items;
      } catch (cause) {
        if (signal.aborted) throw cause;
        sourceCatalogCache.set(directory, undefined);
        return undefined;
      }
    };

    let busySessions = 0;
    let blockedSessions = 0;
    const missingModels = new Set<string>();
    const blockedReasons: string[] = [];
    const addReason = (reason: string | undefined) => {
      if (reason && !blockedReasons.includes(reason)) {
        blockedReasons.push(reason);
      }
    };

    // 3. Evaluate & transfer each root tree inside the MigratingSessions fence.
    for (const [rootID, knownGroup] of roots) {
      signal.throwIfAborted();
      if (this.deps.store.get(drainID)?.state !== "active") return;

      const prevState = existingStates.get(rootID);
      if (
        prevState?.state === "failed" &&
        prevState.attempts >= this.#maxAttempts
      ) {
        blockedSessions += knownGroup.size;
        addReason(
          prevState.reason ??
            `Session transfer failed after ${prevState.attempts} attempts`,
        );
        continue;
      }

      const retryKey = `${drainID}\n${rootID}`;
      const retryAt = this.#retryAfter.get(retryKey);
      if (retryAt !== undefined && retryAt > this.#now()) {
        busySessions += knownGroup.size;
        continue;
      }

      const recordFailedAttempt = (
        ids: readonly string[],
        reason: string,
        count = ids.length,
      ) => {
        const next = drainFailureTransition(
          prevState?.attempts ?? 0,
          this.#maxAttempts,
        );
        this.deps.store.setSessionStates(drainID, ids, next.state, {
          attempts: next.attempts,
          reason,
        });
        if (next.retry) {
          busySessions += count;
          if (!signal.aborted && !this.#closed) {
            this.#scheduleTreeRetry(drainID, rootID, next.attempts);
          }
        } else {
          blockedSessions += count;
          addReason(reason);
        }
      };

      const initialFenceIDs = new Set<string>([
        rootID,
        ...knownGroup,
        ...this.deps.index.descendants(rootID),
        ...buildSessionTree(rootID, nativeChildren),
      ]);
      const fenceReleases: (() => void)[] = [
        this.deps.migrating.begin([...initialFenceIDs]),
      ];
      const fenced = new Set<string>(initialFenceIDs);
      const extendFence = (ids: readonly string[]) => {
        const extra = ids.filter((id) => !fenced.has(id));
        if (!extra.length) return;
        for (const id of extra) fenced.add(id);
        fenceReleases.push(this.deps.migrating.begin(extra));
      };

      try {
        // 3a. Discover complete native descendant tree inside the fence.
        const quiescenceByID = new Map<string, SessionQuiescenceResult>();
        const discoveredChildren = new Map<string, readonly string[]>();
        const queue: string[] = [rootID];
        const seen = new Set<string>();
        let quiescenceFailureReason: string | undefined;

        while (queue.length) {
          signal.throwIfAborted();
          const currentID = queue.shift()!;
          if (seen.has(currentID)) continue;
          seen.add(currentID);
          extendFence([currentID]);
          let q: SessionQuiescenceResult;
          try {
            q = await sourceTransfer.quiescence(
              { sessionID: currentID },
              signal,
            );
          } catch (cause) {
            if (signal.aborted) throw cause;
            this.deps.diagnostic(
              "warn",
              `quiescence read failed (${sourceID}/${currentID})`,
              cause,
            );
            quiescenceFailureReason = errorMessage(cause);
            break;
          }
          quiescenceByID.set(currentID, q);
          discoveredChildren.set(currentID, q.witness.childIDs);
          if (q.witness.childIDs.length) {
            extendFence(q.witness.childIDs);
            for (const childID of q.witness.childIDs) {
              if (!seen.has(childID)) queue.push(childID);
            }
          }
        }

        if (quiescenceFailureReason !== undefined) {
          const reason = sanitizeDrainReason(quiescenceFailureReason);
          const affected = [...new Set([rootID, ...knownGroup])];
          recordFailedAttempt(affected, reason, knownGroup.size);
          continue;
        }

        const treeIDs = buildSessionTree(rootID, discoveredChildren);

        // 3b. Verify every session in the tree is claimed by source (prevent split trees).
        let treeHasUnclaimed = false;
        let treeHasForeign = false;
        for (const id of treeIDs) {
          const owner = this.deps.ownership.get(id);
          if (owner === undefined) {
            sourceAdmission.claim(id, quiescenceByID.get(id)?.parentID);
            treeHasUnclaimed = true;
          } else if (owner !== sourceID) {
            treeHasForeign = true;
          }
        }
        if (treeHasUnclaimed) {
          busySessions += treeIDs.length;
          this.#dirtyPasses.add(drainID);
          continue;
        }
        if (treeHasForeign) {
          blockedSessions += knownGroup.size;
          addReason("Session tree spans multiple container instances");
          continue;
        }

        // 3c. Strict native + OTK quiescence across EVERY session in treeIDs
        // (running subagents make the parent wait on source!).
        let treeBusy = false;
        let treeBlockedReason: string | undefined;
        for (const id of treeIDs) {
          const q = quiescenceByID.get(id)!;
          if (!q.idle) {
            if (q.blocked) {
              treeBlockedReason ??= q.reason ?? "Session cannot be migrated";
            } else {
              treeBusy = true;
            }
          }
          const otk = this.#otkQuiescence(
            sourceRuntime,
            sourceID,
            id,
            q.directory,
          );
          if (otk.state === "busy") {
            treeBusy = true;
          } else if (otk.state === "blocked") {
            treeBlockedReason ??= otk.reason;
          }
        }
        if (treeBusy) {
          busySessions += treeIDs.length;
          continue;
        }
        if (treeBlockedReason) {
          this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
            reason: treeBlockedReason,
          });
          blockedSessions += treeIDs.length;
          addReason(treeBlockedReason);
          continue;
        }

        // 3d. Verify every session directory falls under target's effective mounts
        // and not under source's private home.
        let mountBlockedReason: string | undefined;
        for (const id of treeIDs) {
          const dir = quiescenceByID.get(id)!.directory;
          if (
            !this.deps.runtime.directoryInTargetMounts(targetID, dir, sourceID)
          ) {
            mountBlockedReason =
              `Directory ${dir} is not mounted in the new container`;
            break;
          }
        }
        if (mountBlockedReason) {
          this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
            reason: mountBlockedReason,
          });
          blockedSessions += treeIDs.length;
          addReason(mountBlockedReason);
          continue;
        }

        // 3e. 3-state effective model/effort gate (addendum 1: check ONLY root/parent
        // session's effective selection once no subagent is running on source).
        const rootQ = quiescenceByID.get(rootID)!;
        const targetCatalog = await readTargetCatalog(rootQ.directory);
        signal.throwIfAborted();
        let sourceCatalog: readonly AvailableModelEntry[] | undefined;
        if (
          checkModelAvailability(rootQ.effectiveSelection, targetCatalog)
            .state === "missing"
        ) {
          sourceCatalog = await readSourceCatalog(rootQ.directory);
          signal.throwIfAborted();
        }
        const modelVerdict = checkTreeModelAvailability(
          rootQ.effectiveSelection,
          targetCatalog,
          sourceCatalog,
        );
        if (modelVerdict.state === "unknown") {
          recordFailedAttempt(
            treeIDs,
            "Could not read available models on target container",
          );
          continue;
        }
        if (modelVerdict.state === "missing") {
          this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
            reason: modelVerdict.blockedReason,
          });
          blockedSessions += treeIDs.length;
          for (const missing of modelVerdict.missingModels) {
            missingModels.add(missing);
          }
          addReason(modelVerdict.blockedReason);
          continue;
        }

        // 3f. Export and import parent-before-child with 409 recovery, backoff & witness re-check.
        // Hold per-session lock across export/import/recheck/commit so deferred cleanup
        // can never interleave its ownership check or deletion with a commit.
        const witnessMap = new Map<string, SessionTransferWitness>(
          treeIDs.map((id) => [id, quiescenceByID.get(id)!.witness]),
        );
        const cleanupAbortedTree = async (importedIDs: readonly string[]) => {
          const importedSet = new Set(importedIDs);
          const unimported = treeIDs.filter((id) => !importedSet.has(id));
          if (unimported.length) {
            this.deps.ownership.clearQuietPendingImport(targetID, unimported);
          }
          if (importedIDs.length) {
            await this.#cleanupUnownedTargetCopies(
              drainID,
              targetID,
              importedIDs,
              true,
              { acquireLock: false },
            );
          }
        };

        const recordTreeFailure = async (
          importedIDs: readonly string[],
          reason: string,
        ) => {
          await cleanupAbortedTree(importedIDs);
          const safeReason = sanitizeDrainReason(
            reason,
            "Session transfer failed",
          );
          recordFailedAttempt(treeIDs, safeReason);
        };

        const stepOutcome = await this.#withSessionLock(treeIDs, async () => {
          const treeSet = new Set(treeIDs);
          let sourceActivityReason: string | undefined;
          const stopIndexWatch = this.deps.index.observe(
            (entry, previous, delta) => {
              if (delta || sourceActivityReason) return;
              const inTree = treeSet.has(entry.id) ||
                (entry.parentID !== undefined && treeSet.has(entry.parentID));
              if (!inTree) return;
              const owner = entry.owner ?? this.deps.ownership.get(entry.id);
              if (owner !== sourceID) return;
              if (
                !treeSet.has(entry.id) ||
                entry.status !== "idle" ||
                entry.attention.permissions > 0 ||
                entry.attention.questions > 0 ||
                !!entry.deleted ||
                (previous !== undefined &&
                  entry.timeUpdated !== previous.timeUpdated)
              ) {
                sourceActivityReason =
                  "Source session activity observed before handoff";
              }
            },
          );

          try {
            this.deps.ownership.markQuietPendingImport(targetID, treeIDs);
            const importedIDs: string[] = [];
            let transferFailedReason: string | undefined;

            try {
              for (const id of treeIDs) {
                signal.throwIfAborted();
                if (this.deps.store.get(drainID)?.state !== "active") {
                  await cleanupAbortedTree(importedIDs);
                  return "return" as const;
                }
                const exported = await sourceTransfer.exportSession(
                  { sessionID: id },
                  signal,
                );
                if (!witnessMatches(exported.witness, witnessMap.get(id)!)) {
                  transferFailedReason =
                    "Session changed on source container during export";
                  break;
                }
                let result = await targetTransfer.importSession({
                  sessionID: id,
                  payload: exported.payload,
                  directory: exported.directory,
                }, signal);

                if (result.outcome === "conflict-existing") {
                  // Stale unowned copy on target while ownership is still on source:
                  // delete target copy and re-import once from a fresh export.
                  await targetTransfer.removeUnownedCopy(
                    { sessionID: id },
                    signal,
                  );
                  const fresh = await sourceTransfer.exportSession(
                    { sessionID: id },
                    signal,
                  );
                  if (!witnessMatches(fresh.witness, witnessMap.get(id)!)) {
                    transferFailedReason =
                      "Session changed on source container during re-export";
                    break;
                  }
                  result = await targetTransfer.importSession({
                    sessionID: id,
                    payload: fresh.payload,
                    directory: fresh.directory,
                  }, signal);
                }

                if (result.outcome !== "imported") {
                  transferFailedReason = result.reason ??
                    `Import failed (${result.outcome})`;
                  break;
                }
                importedIDs.push(id);
                this.#cleanedImports.delete(`${drainID}\n${id}`);
                this.deps.store.setSessionState(drainID, id, "imported", {
                  witness: witnessMap.get(id),
                });
              }
            } catch (cause) {
              if (signal.aborted || isCancellation(cause)) {
                await cleanupAbortedTree(importedIDs);
                throw cause;
              }
              transferFailedReason = errorMessage(cause);
            }

            if (transferFailedReason) {
              await recordTreeFailure(importedIDs, transferFailedReason);
              return "continue" as const;
            }

            // 3g. Re-verify source quiescence AND exact witness match concurrently right before commit.
            let preCommitMismatch: string | undefined;
            let rechecks: SessionQuiescenceResult[] = [];
            try {
              signal.throwIfAborted();
              rechecks = await Promise.all(
                treeIDs.map((id) =>
                  sourceTransfer.quiescence({ sessionID: id }, signal)
                ),
              );
              for (let i = 0; i < treeIDs.length; i++) {
                const id = treeIDs[i];
                const recheck = rechecks[i];
                if (!recheck.idle || recheck.blocked) {
                  preCommitMismatch = recheck.reason ??
                    "Session became active before handoff";
                  break;
                }
                if (!witnessMatches(recheck.witness, witnessMap.get(id)!)) {
                  preCommitMismatch =
                    "Session transcript or children changed before handoff";
                  break;
                }
              }
            } catch (cause) {
              if (signal.aborted || isCancellation(cause)) {
                await cleanupAbortedTree(importedIDs);
                throw cause;
              }
              preCommitMismatch = errorMessage(cause);
            }

            if (!preCommitMismatch && sourceActivityReason) {
              preCommitMismatch = sourceActivityReason;
            }

            if (preCommitMismatch) {
              await recordTreeFailure(importedIDs, preCommitMismatch);
              return "continue" as const;
            }

            if (
              signal.aborted ||
              this.deps.store.get(drainID)?.state !== "active"
            ) {
              await cleanupAbortedTree(importedIDs);
              return "return" as const;
            }

            // Synchronous OTK quiescence scan across EVERY tree member immediately before commit
            // (no await between this scan and ownership.transfer, catching local outbox enqueues).
            let otkBusy = false;
            let otkBlockedReason: string | undefined;
            for (let i = 0; i < treeIDs.length; i++) {
              const id = treeIDs[i];
              const otk = this.#otkQuiescence(
                sourceRuntime,
                sourceID,
                id,
                rechecks[i].directory,
              );
              if (otk.state === "busy") {
                otkBusy = true;
                break;
              }
              if (otk.state === "blocked") {
                otkBlockedReason ??= otk.reason;
              }
            }
            if (otkBusy || otkBlockedReason) {
              await cleanupAbortedTree(importedIDs);
              if (otkBusy) {
                busySessions += treeIDs.length;
              } else {
                this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
                  reason: otkBlockedReason,
                });
                blockedSessions += treeIDs.length;
                addReason(otkBlockedReason);
              }
              return "continue" as const;
            }

            // 3h. ONE atomic SQLite write transaction + synchronous live handoff!
            // ownership.transfer commits SessionOwners.transfer + onWrite in a single tx,
            // then synchronously updates caches, quiet sets, IndexStore.transferOwner,
            // digest lease repartition, and Connections.transferSessionOwner.
            let committed = false;
            try {
              this.deps.ownership.transfer(
                treeIDs,
                sourceID,
                targetID,
                (tx) => {
                  this.deps.directory.bumpGeneration(treeIDs, sourceID, tx);
                  this.deps.heldTranscripts.deleteSessions(
                    treeIDs,
                    sourceID,
                    tx,
                  );
                  this.deps.store.setSessionStates(
                    drainID,
                    treeIDs,
                    "transferred",
                    { witness: witnessMap },
                    tx,
                  );
                  this.deps.store.db.afterCommit(tx, () => {
                    committed = true;
                  });
                },
              );
            } catch (cause) {
              const moved = committed ||
                treeIDs.some((id) =>
                  this.deps.ownership.store.get(id) === targetID
                );
              if (!moved) {
                await recordTreeFailure(importedIDs, errorMessage(cause));
                return "continue" as const;
              }
              this.deps.diagnostic(
                "warn",
                `post-commit ownership observer failed (${drainID})`,
                cause,
              );
            }

            // Target now durably owns treeIDs; drop any stale deferred cleanup entries.
            this.#pruneDeferredCleanup(targetID, treeIDs);
            return "committed" as const;
          } finally {
            stopIndexWatch();
          }
        });

        if (stepOutcome === "return") return;
        if (stepOutcome === "continue") continue;

        // Post-CAS target hydration (non-blocking).
        const hydrate = this.deps.hydrateTarget
          ? this.deps.hydrateTarget(targetID, treeIDs, this.#stop.signal)
          : targetRuntime.harness.core.hydrate?.(treeIDs, this.#stop.signal);
        if (hydrate) {
          void hydrate.catch((cause) => {
            if (!this.#closed && !isCancellation(cause)) {
              this.deps.diagnostic(
                "warn",
                `post-transfer hydrate (${targetID})`,
                cause,
              );
            }
          });
        }

        // Keep source copies intact; re-read source witness once to warn on late activity.
        void this.#verifyPostCommitSourceWitness(
          drainID,
          sourceTransfer,
          treeIDs,
          witnessMap,
        );
      } finally {
        for (const release of fenceReleases.reverse()) release();
      }
    }

    // 3bis. Shared-state secondary slot ownership transfer:
    // when a secondary slot lacks sessionTransfer but a matching same-kind connected
    // target secondary slot already observes the idle session, hand off ownership cleanly.
    const secondaryAccounted = new Set<string>();
    const targetSlots = this.deps.runtime.profileInstances(targetID);
    for (const sourceSlot of effectiveSourceSlots) {
      signal.throwIfAborted();
      if (this.deps.store.get(drainID)?.state !== "active") return;
      const sourceSlotID = sourceSlot.descriptor.id;
      if (sourceSlotID === sourceID) continue;
      if (sourceSlot.harness.capabilities.sessionTransfer) continue;
      const slotLive = this.#liveOwnedSessions(sourceSlotID);
      if (!slotLive.length) continue;

      const targetSlot = findMatchingSecondarySlot(
        sourceSlot,
        targetID,
        targetSlots,
      );
      if (!targetSlot || !targetSlot.serving) continue;
      const targetSlotID = targetSlot.descriptor.id;

      let observedRows: readonly {
        id: string;
        directory: string;
        parentID?: string;
      }[];
      try {
        // Route native identity lookup through SessionReads without target admission:
        // slotLive is still owned by sourceSlotID (already filtered by SessionDirectory)
        // and may not yet be observed on targetSlot.
        observedRows = await this.deps.sessionReads.for({
          harness: targetSlot.harness,
        }).identities(
          slotLive,
          signal,
          "background",
        );
      } catch (cause) {
        if (signal.aborted || isCancellation(cause)) throw cause;
        this.deps.diagnostic(
          "warn",
          `secondary slot identity lookup failed (${targetSlotID})`,
          cause,
        );
        continue;
      }
      signal.throwIfAborted();
      if (!observedRows.length) continue;

      const observedByID = new Map(
        observedRows.map((row) => [row.id, row] as const),
      );
      const secondaryChildren = new Map<string, string[]>();
      const addChild = (parent: string | undefined, child: string) => {
        if (!parent || parent === child) return;
        let list = secondaryChildren.get(parent);
        if (!list) secondaryChildren.set(parent, list = []);
        if (!list.includes(child)) list.push(child);
      };
      const secondaryParentOf = (id: string) =>
        observedByID.get(id)?.parentID ??
          this.deps.index.getMetadata(id)?.parentID;
      for (const id of slotLive) {
        addChild(secondaryParentOf(id), id);
      }
      const secondaryRoots = new Map<string, Set<string>>();
      for (const id of slotLive) {
        const rootID = findRootSessionID(id, secondaryParentOf);
        let group = secondaryRoots.get(rootID);
        if (!group) secondaryRoots.set(rootID, group = new Set());
        group.add(id);
      }

      for (const [rootID, knownGroup] of secondaryRoots) {
        signal.throwIfAborted();
        if (this.deps.store.get(drainID)?.state !== "active") return;

        for (const desc of this.deps.index.descendants(rootID)) {
          addChild(secondaryParentOf(desc), desc);
        }
        const treeIDs = buildSessionTree(rootID, secondaryChildren);
        if (!treeIDs.every((id) => observedByID.has(id))) {
          continue;
        }
        if (
          treeIDs.some((id) => this.deps.ownership.get(id) !== sourceSlotID)
        ) {
          for (const id of knownGroup) secondaryAccounted.add(id);
          blockedSessions += knownGroup.size;
          addReason("Session tree spans multiple container instances");
          continue;
        }

        const releaseFence = this.deps.migrating.begin(treeIDs);
        try {
          let treeBusy = false;
          let treeBlockedReason: string | undefined;
          for (const id of treeIDs) {
            const dir = observedByID.get(id)?.directory ??
              this.deps.index.getMetadata(id)?.directory ?? "";
            const otk = this.#otkQuiescence(sourceSlot, sourceID, id, dir);
            if (otk.state === "busy") {
              treeBusy = true;
            } else if (otk.state === "blocked") {
              treeBlockedReason ??= otk.reason;
            }
          }
          if (treeBusy) {
            for (const id of treeIDs) secondaryAccounted.add(id);
            busySessions += treeIDs.length;
            continue;
          }
          if (treeBlockedReason) {
            for (const id of treeIDs) secondaryAccounted.add(id);
            this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
              reason: treeBlockedReason,
            });
            blockedSessions += treeIDs.length;
            addReason(treeBlockedReason);
            continue;
          }

          let mountBlockedReason: string | undefined;
          for (const id of treeIDs) {
            const dir = observedByID.get(id)?.directory ??
              this.deps.index.getMetadata(id)?.directory ?? "";
            if (
              dir !== "" &&
              !this.deps.runtime.directoryInTargetMounts(
                targetID,
                dir,
                sourceID,
              )
            ) {
              mountBlockedReason =
                `Directory ${dir} is not mounted in the new container`;
              break;
            }
          }
          if (mountBlockedReason) {
            for (const id of treeIDs) secondaryAccounted.add(id);
            this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
              reason: mountBlockedReason,
            });
            blockedSessions += treeIDs.length;
            addReason(mountBlockedReason);
            continue;
          }

          const outcome = await this.#withSessionLock(treeIDs, () => {
            if (
              signal.aborted ||
              this.deps.store.get(drainID)?.state !== "active"
            ) {
              return Promise.resolve("return" as const);
            }
            let otkBusy = false;
            let otkBlockedReason: string | undefined;
            for (const id of treeIDs) {
              if (this.deps.ownership.get(id) !== sourceSlotID) {
                return Promise.resolve("continue" as const);
              }
              const dir = observedByID.get(id)?.directory ??
                this.deps.index.getMetadata(id)?.directory ?? "";
              const otk = this.#otkQuiescence(sourceSlot, sourceID, id, dir);
              if (otk.state === "busy") {
                otkBusy = true;
                break;
              }
              if (otk.state === "blocked") {
                otkBlockedReason ??= otk.reason;
              }
            }
            if (otkBusy) {
              for (const id of treeIDs) secondaryAccounted.add(id);
              busySessions += treeIDs.length;
              return Promise.resolve("continue" as const);
            }
            if (otkBlockedReason) {
              for (const id of treeIDs) secondaryAccounted.add(id);
              this.deps.store.setSessionStates(drainID, treeIDs, "blocked", {
                reason: otkBlockedReason,
              });
              blockedSessions += treeIDs.length;
              addReason(otkBlockedReason);
              return Promise.resolve("continue" as const);
            }

            let committed = false;
            try {
              this.deps.ownership.transfer(
                treeIDs,
                sourceSlotID,
                targetSlotID,
                (tx) => {
                  this.deps.directory.bumpGeneration(treeIDs, sourceSlotID, tx);
                  this.deps.heldTranscripts.deleteSessions(
                    treeIDs,
                    sourceSlotID,
                    tx,
                  );
                  this.deps.store.setSessionStates(
                    drainID,
                    treeIDs,
                    "transferred",
                    {},
                    tx,
                  );
                  this.deps.store.db.afterCommit(tx, () => {
                    committed = true;
                  });
                },
              );
            } catch (cause) {
              const moved = committed ||
                treeIDs.some((id) =>
                  this.deps.ownership.store.get(id) === targetSlotID
                );
              if (!moved) {
                this.deps.diagnostic(
                  "warn",
                  `secondary slot ownership transfer failed (${drainID})`,
                  cause,
                );
                return Promise.resolve("continue" as const);
              }
              this.deps.diagnostic(
                "warn",
                `post-commit ownership observer failed (${drainID})`,
                cause,
              );
            }
            return Promise.resolve("committed" as const);
          });

          if (outcome === "return") return;
          if (outcome === "continue") continue;

          const hydrate = this.deps.hydrateTarget
            ? this.deps.hydrateTarget(
              targetSlotID,
              treeIDs,
              this.#stop.signal,
            )
            : targetSlot.harness.core.hydrate?.(treeIDs, this.#stop.signal);
          if (hydrate) {
            void hydrate.catch((cause) => {
              if (!this.#closed && !isCancellation(cause)) {
                this.deps.diagnostic(
                  "warn",
                  `post-transfer hydrate (${targetSlotID})`,
                  cause,
                );
              }
            });
          }
        } finally {
          releaseFence();
        }
      }
    }

    // 4. Multi-slot retirement check across EVERY slot of the source profile.
    if (this.deps.store.get(drainID)?.state !== "active" || signal.aborted) {
      return;
    }

    let totalRemaining = 0;
    let slotHasActiveEffect = false;
    let slotHasNonIdle = false;
    let secondaryRemainingAfter = 0;
    for (const slot of effectiveSourceSlots) {
      const slotLive = this.#liveOwnedSessions(slot.descriptor.id);
      totalRemaining += slotLive.length;
      if (slot.descriptor.id !== sourceID) {
        for (const id of slotLive) {
          if (!secondaryAccounted.has(id)) secondaryRemainingAfter++;
        }
      }
      if (slot.hasActiveEffect()) slotHasActiveEffect = true;
      for (const id of slotLive) {
        const meta = this.deps.index.getMetadata(id);
        if (meta && meta.status !== "idle") slotHasNonIdle = true;
      }
    }

    if (secondaryRemainingAfter > 0) {
      blockedSessions += secondaryRemainingAfter;
      addReason(
        `${secondaryRemainingAfter} ${
          secondaryRemainingAfter === 1 ? "session remains" : "sessions remain"
        } on a non-transferable container adapter`,
      );
    }

    const openPtys = this.#openContainerPtysForProfile(sourceID);
    if (openPtys.length > 0) {
      addReason("Open terminal in container");
    }

    let unclaimedRemaining = false;
    let finalInventoryUnknown = false;
    if (
      totalRemaining === 0 && !slotHasActiveEffect && !slotHasNonIdle &&
      openPtys.length === 0
    ) {
      // Re-verify no unclaimed native sessions appeared on any slot before retiring source.
      for (const slot of effectiveSourceSlots) {
        const transfer = slot.harness.capabilities.sessionTransfer;
        if (!transfer) continue;
        if (!slot.serving) {
          finalInventoryUnknown = true;
          break;
        }
        let latestNative: { items: readonly NativeSessionSummary[] };
        try {
          latestNative = await transfer.listNativeSessions({}, signal);
        } catch (cause) {
          if (signal.aborted || this.#closed) return;
          this.deps.diagnostic(
            "warn",
            `final native inventory failed (${slot.descriptor.id})`,
            cause,
          );
          finalInventoryUnknown = true;
          break;
        }
        const slotAdmission = this.deps.ownership.scope(slot.publication());
        for (const item of latestNative.items) {
          if (this.deps.ownership.get(item.id) === undefined) {
            if (slotAdmission.claim(item.id, item.parentID)) {
              unclaimedRemaining = true;
            }
          }
        }
      }
    }

    if (finalInventoryUnknown) {
      if (signal.aborted || this.#closed) return;
      const attempt = (this.#retireInventoryAttempts.get(drainID) ?? 0) + 1;
      this.#retireInventoryAttempts.set(drainID, attempt);
      this.#scheduleTreeRetry(drainID, "__retire__", attempt);
      this.#publishMetrics(drainID, {
        moved: countMoved(),
        busy: 0,
        blocked: 0,
        remaining: 0,
        missingModels: [],
      });
      return;
    }

    if (unclaimedRemaining) {
      this.#retireInventoryAttempts.delete(drainID);
      this.#dirtyPasses.add(drainID);
      return;
    }

    const moved = countMoved();
    if (
      totalRemaining === 0 &&
      !slotHasActiveEffect &&
      !slotHasNonIdle &&
      openPtys.length === 0
    ) {
      this.#retireInventoryAttempts.delete(drainID);
      if (this.deps.store.get(drainID)?.state !== "active" || signal.aborted) {
        return;
      }
      try {
        await this.deps.runtime.stopInstance(sourceID, { allowDraining: true });
      } catch (cause) {
        if (signal.aborted || this.#closed) return;
        this.deps.diagnostic(
          "warn",
          `retire drained container (${sourceID})`,
          cause,
        );
        this.#publishMetrics(drainID, {
          moved,
          busy: 0,
          blocked: 0,
          remaining: 0,
          missingModels: [],
          blockedReason: `Failed to stop drained container: ${
            errorMessage(cause)
          }`,
        });
        return;
      }
      if (this.deps.store.get(drainID)?.state === "active") {
        this.deps.store.complete(drainID);
      }
      this.#clearDrainRuntime(drainID);
      this.#publishMetrics(drainID, {
        moved,
        busy: 0,
        blocked: 0,
        remaining: 0,
        missingModels: [],
      });
      return;
    }

    this.#publishMetrics(drainID, {
      moved,
      busy: busySessions,
      blocked: blockedSessions,
      remaining: totalRemaining,
      missingModels: [...missingModels].sort(),
      blockedReason: blockedReasons[0],
    });
  }
}
