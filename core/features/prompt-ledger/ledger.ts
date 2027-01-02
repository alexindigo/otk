// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { HarnessError } from "@otk/harness";
import {
  ascendingID,
  canonicalRequest,
  type ContentOp,
  type ContentSession,
  type LedgerFact,
  ledgerFinal,
  ledgerInputParts,
  ledgerKind,
  ledgerLocal,
  ledgerSelection,
  type LedgerState,
  ledgerTransition,
  localPromptDelivery,
  type MessageCursor,
  type OperationContext,
  OperationFailure,
  type OutboxFrame,
  type OutboxID,
  type OutboxInput,
  type OutboxPrompt,
  type OutboxStatus,
  type PeerPromptOrigin,
  type PromptBlocked,
  promptBranchBoundary,
  type PromptDeliveryCapability,
  type PromptEvidence,
  type PromptReceipt,
  type PromptSelection,
  type PublicFailure,
  requestFingerprint,
  type ServerFrame,
  sha256,
  type SubmissionReceipt,
  type ViewLease,
  type WaitReason,
  type WithdrawReceipt,
} from "@otk/protocol";
import {
  type BranchScope,
  type LedgerRow,
  type OtkDb,
  PluginPolicyStore,
  type PluginPromptAutomation,
  PromptLedgerStore,
  type SessionDirectory,
  type StoreWrite,
} from "@otk/store";
import {
  assertPublicationActive,
  assertSessionClaimed,
  type SessionAdmission,
} from "../../index/ownership.ts";
import type { IndexStore } from "../../index/store.ts";
import type { RequestCoordinator } from "../../requests/coordinator.ts";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  readExecution,
} from "../../requests/policies.ts";
import type { FrameSource } from "../../ws/connections.ts";
import { object, sessionID, text } from "../../ws/params.ts";
import type {
  RpcContext,
  RpcRegistry,
  SessionTarget,
} from "../../ws/registry.ts";
import { promptParts, selectionEdits } from "../prompt-parts.ts";
import { capability } from "../session-capability.ts";
import type { PreservePromptBranch } from "../saved-branches.ts";
import { reportedReads } from "../../reports/reads.ts";
import type { SessionID } from "@otk/contract";
import {
  assertPromptBranchCurrent,
  decidePromptBranch,
  promptBranchChanged,
  sameBranchAdmission,
} from "./branch.ts";
import {
  activityEvidence,
  activityKnown,
  BLOCKER_RECHECK_DELAYS_MS,
  decideDelivery,
  decisionNeedsLiveHydrate,
  type HandoffBlock,
  legacyObservationNeedsLiveHydrate,
  nativeIdle,
  nextBlockerRecheckDelay,
  promptSelectionIdle,
} from "./scheduler.ts";
import { commandInput } from "../commands.ts";
import { shellInput } from "../shell.ts";
import {
  isNonHumanPrompt,
  ledgerItem,
  ledgerNativeCancellable,
  ledgerRecallable,
  ledgerResendable,
  ledgerStatus,
  nativePromptAbsent,
  type ProjectionFacts,
  stoppedBeforeStart,
} from "./projection.ts";
import {
  activeAutomationCompetitor,
  automationEvidenceValid,
  type AutomationHooks,
  automationMatches,
  type AutomationSettlement,
  automationSettlementState,
  nonHumanReleasesPayload,
  type PluginPrompt,
  type PluginPromptAdmission,
  pluginPromptPayload,
} from "./automation.ts";

type Row = LedgerRow<LedgerState>;
export interface PeerPrompt {
  sessionID: string;
  messageID: string;
  text: string;
  delivery: "queue" | "steer";
  fingerprint: string;
  origin: PeerPromptOrigin;
  selection: PromptSelection;
}
export interface PeerPromptReceipt {
  targetSessionID: string;
  messageID: string;
  state: LedgerState;
  deduplicated?: true;
}
type LedgerChanges = Pick<OutboxFrame, "settled" | "rejection">;

export interface HandoffTimings {
  hydrateMs: number;
  effectWaitMs: number;
  preflightMs: number;
  selectionMs: number;
  provenanceMs: number;
  postMs: number;
  totalMs: number;
}

/** One content-free, bounded record per slow handoff, including failed attempts. */
export function formatSlowHandoffDiagnostic(
  identity: {
    sessionID: string;
    messageID: string;
    instance: string;
    generation?: string;
  },
  timings: HandoffTimings,
  threshold = 1000,
): string | undefined {
  if (timings.totalMs <= threshold) return;
  return JSON.stringify({
    report: "slow-prompt-handoff",
    ...identity,
    ...timings,
  });
}

export function retainedOutboxRejection(
  failure: OperationFailure,
): PublicFailure | undefined {
  const { reason, record } = failure.facts ?? {};
  if (failure.outcome !== "rejected" || !record) return;
  return {
    code: failure.code,
    diagnosticID: failure.diagnosticID,
    retry: "none",
    facts: { action: "session.prompt", reason, record, outcome: "rejected" },
  };
}

const phases = new Set<unknown>([
  "admitted",
  "waiting",
  "handed",
  "accepted",
  "started",
  "settled",
  "withdrawn",
  "unknown",
]);
const enqueued = metadataReceipt("prompt-outbox-enqueued", (value) => {
  const row = object(value);
  const state = object(row.state);
  if (!phases.has(state.phase)) throw new TypeError("Invalid ledger receipt");
  return {
    messageID: text(row, "messageID")!,
    state: state as unknown as LedgerState,
  };
});
const recalled = metadataReceipt("prompt-outbox-recalled", (value) => {
  const row = object(value);
  if (typeof row.recalled !== "boolean") {
    throw new TypeError("Invalid recall receipt");
  }
  return { recalled: row.recalled };
});
const retried = metadataReceipt("prompt-outbox-retried", (value) => {
  const row = object(value);
  if (typeof row.queued !== "boolean") {
    throw new TypeError("Invalid resend receipt");
  }
  const messageID = text(row, "messageID", true);
  return messageID === undefined
    ? { queued: row.queued }
    : { queued: row.queued, messageID };
});
function identity(p: Record<string, unknown>): OutboxID {
  const messageID = text(p, "messageID")!;
  if (!/^msg_[a-zA-Z0-9]{20,40}$/.test(messageID)) {
    throw new HarnessError("params", "Invalid prompt message identity");
  }
  return { sessionID: sessionID(p)!, messageID };
}
function prompt(p: Record<string, unknown>): OutboxPrompt {
  if (
    p.mode !== "normal" ||
    p.delivery !== undefined && p.delivery !== "queue" &&
      p.delivery !== "steer" && p.delivery !== "idle"
  ) {
    throw new HarnessError("params", "Expected normal prompt delivery");
  }
  const model = p.model === undefined ? undefined : object(p.model);
  const agent = text(p, "agent", true), variant = text(p, "variant", true);
  const branchScope = parseBranchScope(p.branchScope);
  const branchConsent = text(p, "branchConsent", true);
  const afterRecall = recalledVersion(p);
  return {
    ...identity(p),
    mode: "normal",
    parts: promptParts(p.parts),
    delivery: p.delivery === "steer" ? "steer" : "queue",
    ...(agent === undefined ? {} : { agent }),
    ...(variant === undefined ? {} : { variant }),
    ...selectionEdits(p),
    ...(branchScope ? { branchScope } : {}),
    ...(branchConsent ? { branchConsent } : {}),
    ...(afterRecall ? { afterRecall } : {}),
    ...(model
      ? {
        model: {
          provider: text(model, "provider")!,
          model: text(model, "model")!,
        },
      }
      : {}),
  };
}
function recalledVersion(p: Record<string, unknown>): string | undefined {
  const afterRecall = text(p, "afterRecall", true);
  if (afterRecall !== undefined && !/^[a-f0-9]{64}$/.test(afterRecall)) {
    throw new HarnessError("params", "Invalid recalled prompt version");
  }
  return afterRecall;
}

/** Every composer send's input: a prompt, a slash command or skill, or a
 * shell command (addendum 1). Commands and shell share their RPCs' parsers. */
export function ledgerInput(p: Record<string, unknown>): OutboxInput {
  if (p.kind === undefined || p.kind === "prompt") return prompt(p);
  if (p.kind !== "command" && p.kind !== "shell") {
    throw new HarnessError("params", "Unknown ledger input kind");
  }
  const { messageID } = identity(p);
  const afterRecall = recalledVersion(p);
  const recalled = afterRecall ? { afterRecall } : {};
  return jsonValue(
    p.kind === "command"
      ? { ...commandInput(p), kind: "command", messageID, ...recalled }
      : { ...shellInput(p), kind: "shell", messageID, ...recalled },
  );
}

/** The input as the ledger stores it: absent options are absent, never
 * `undefined`, so its canonical form and fingerprint are stable. */
export function jsonValue<T>(value: T): T {
  return parseJson(JSON.stringify(value)) as T;
}

function parseBranchScope(value: unknown): OutboxPrompt["branchScope"] {
  if (value === undefined) return;
  const input = object(value);
  const profile = text(input, "profile")!;
  const boundaryID = text(input, "boundaryID", true);
  if (!/^[a-f\d-]{36}$/.test(profile) || (boundaryID?.length ?? 0) > 4096) {
    throw new HarnessError("params", "Invalid saved-branch scope");
  }
  return { profile, ...(boundaryID === undefined ? {} : { boundaryID }) };
}
const scope = ({ sessionID }: OutboxID) => ({ sessionID });
const blockKey = (sessionID: string, messageID: string) =>
  `${sessionID}\n${messageID}`;
const same = (a: LedgerState, b: LedgerState) =>
  JSON.stringify(a) === JSON.stringify(b);

/** A native content event as a fact about one exact ledger record. Native V2
 * promotion turns a pending inbox item into a history row: that is the Recall
 * cutoff. On V1 a history row records the prompt; its reply starts it. */
export function contentFact(
  event: ContentOp,
  delivery: PromptDeliveryCapability,
): { messageID: string; fact: LedgerFact } | undefined {
  if (event.op !== "message.upsert") return;
  const message = event.message;
  if (message.role === "assistant" && message.replyTo) {
    return {
      messageID: message.replyTo,
      fact: { type: "started", evidence: "native-reply" },
    };
  }
  if (message.role !== "user" || typeof message.origin === "string") return;
  if (message.inbox) {
    return {
      messageID: message.id,
      fact: { type: "admitted", evidence: "native-inbox" },
    };
  }
  return {
    messageID: message.id,
    fact: delivery.recall === "native-pending"
      ? { type: "started", evidence: "native-promotion" }
      : { type: "admitted", evidence: "native-history" },
  };
}

/** One handoff through the adapter port its kind names. Commands and shell
 * reuse the same ports as their RPCs; a prompt carries its delivery mode. */
export function handOver(
  target: SessionTarget,
  input: OutboxInput,
  mode: "queue" | "steer" | "idle",
  operation: OperationContext,
): Promise<PromptReceipt | SubmissionReceipt | PromptBlocked | void> {
  switch (input.kind) {
    case "command": {
      const { kind: _, afterRecall: __, ...command } = input;
      return capability(target, "commands").command(command, operation);
    }
    case "shell": {
      const { kind: _, afterRecall: __, ...shell } = input;
      return capability(target, "shell").shell(shell, operation);
    }
    default:
      return capability(target, "prompt").prompt(
        { ...input, delivery: mode },
        operation,
      );
  }
}

/** The wait a no-admission blocker names (addendum 4). */
export function blockedReason(blocker: PromptBlocked["blocker"]): WaitReason {
  return blocker === "selection-needs-idle"
    ? "selection-change"
    : "current-reply";
}

/** Deferrals that only fresh native activity can clear. */
export function remembersBlocker(fact: LedgerFact): fact is {
  type: "deferred";
  reason: "selection-change" | "current-reply";
} {
  return fact.type === "deferred" &&
    (fact.reason === "selection-change" || fact.reason === "current-reply");
}

/** Build the remembered native blocker using the activity revision sampled
 * before `handOver()` started, so an idle edge arriving while the deferred
 * handoff was in flight still clears the blocker immediately. */
export function handoffBlocker(
  fact: LedgerFact,
  activityBeforeHandoff: number,
): HandoffBlock | undefined {
  return remembersBlocker(fact)
    ? { reason: fact.reason, since: activityBeforeHandoff }
    : undefined;
}

/** Native content that can clear an inbox ahead of a held record: an item
 * left the inbox, or one was promoted into history. */
export function inboxCleared(event: ContentOp): boolean {
  return event.op === "message.remove" ||
    event.op === "message.upsert" && event.message.role === "user" &&
      !event.message.inbox;
}

/** A started receipt for V2 can only refer to its reserved native identity. */
export function reportedPromotion(
  value: { message: string; state: string } | undefined,
  correlation: string,
): boolean {
  return value?.state === "started" && value.message === correlation;
}

/** The adapter's answer to one handoff, as a ledger fact. */
export function receiptFact(
  messageID: string,
  receipt: PromptReceipt | SubmissionReceipt | PromptBlocked | void,
): LedgerFact {
  // Proven no-admission: nothing reached native, the input stays here.
  if (receipt?.state === "blocked") {
    return { type: "deferred", reason: blockedReason(receipt.blocker) };
  }
  // The adapter ran it, but native named no message: it started, and its
  // input is released. It is never offered again (D119).
  if (receipt && receipt.state === "unconfirmed") {
    return { type: "started", evidence: "adapter-completed" };
  }
  if (
    !receipt || !("messageID" in receipt) || receipt.messageID !== messageID
  ) {
    return { type: "lost", evidence: "no-receipt" };
  }
  if (receipt.state === "started") {
    return { type: "started", evidence: "native-promotion" };
  }
  return receipt.state === "queued"
    ? {
      type: "admitted",
      evidence: "native-inbox",
      ...(receipt.ahead ? { ahead: receipt.ahead } : {}),
    }
    : { type: "ack" };
}

/** A handoff failure before or after the native boundary, as a ledger fact. */
export function failureFact(
  cause: unknown,
  attempted: boolean,
  delivery: PromptDeliveryCapability,
): LedgerFact {
  if (!(cause instanceof OperationFailure)) {
    return { type: "lost", evidence: "no-receipt" };
  }
  if (!attempted && cause.code === promptBranchChanged) {
    return { type: "deferred", reason: "branch-check" };
  }
  if (!attempted && cause.code === "session.migrating") {
    return { type: "deferred", reason: "session-operation" };
  }
  if (!attempted && cause.outcome === "unavailable") {
    return { type: "deferred", reason: "session-unavailable" };
  }
  if (cause.outcome === "rejected" && cause.code === "session.busy") {
    // V2 refuses a selection change into a busy session; V1 found it busy.
    const reason: WaitReason = delivery.queue === "native"
      ? "selection-change"
      : "current-reply";
    return { type: "deferred", reason };
  }
  if (cause.outcome === "rejected") {
    return {
      type: "refused",
      reason: typeof cause.facts?.reason === "string"
        ? cause.facts.reason
        : "The prompt was rejected before delivery.",
    };
  }
  return { type: "lost", evidence: "no-receipt" };
}

const persistentSessionTables = [
  ["task_sessions", "session"],
  ["held_transcript_sessions", "session_id"],
  ["session_seen", "session"],
  ["session_finishes", "session"],
] as const;

const availableSessionTables = new WeakMap<
  OtkDb,
  readonly (readonly [string, string])[]
>();

function knownInPersistentStore(db: OtkDb, sessionID: string): boolean {
  let tables = availableSessionTables.get(db);
  if (!tables) {
    const check = db.connection.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    );
    tables = persistentSessionTables.filter(([table]) => !!check.get(table));
    availableSessionTables.set(db, tables);
  }
  for (const [table, column] of tables) {
    if (
      db.connection.prepare(`SELECT 1 FROM ${table} WHERE ${column}=? LIMIT 1`)
        .get(sessionID)
    ) return true;
  }
  return false;
}

/** Admit a session already proven in OTK's persistent index, directory, or
 * store without blocking on native `identities()` reads while a harness is
 * still connecting. */
export function admitKnownLedgerSession(input: {
  sessionID: string;
  admission: SessionAdmission;
  metadata?: { id: string; parentID?: string; deleted?: unknown };
  directory?: Pick<SessionDirectory, "verdict">;
  inLedger: boolean;
  db: OtkDb;
}): "admitted" | "rejected" | "unknown" | "retired" {
  const { sessionID, admission, metadata, directory, inLedger, db } = input;
  if (!admission.active()) return "retired";
  const verdict = directory?.verdict({
    instanceID: admission.instanceID,
    sessionID,
  });
  if (verdict && verdict.state !== "live") return "rejected";
  if (!admission.allows(sessionID)) return "rejected";
  if (metadata?.deleted) return "rejected";
  const proven = !!metadata || inLedger || (verdict?.generation ?? 0) > 0 ||
    knownInPersistentStore(db, sessionID);
  if (!proven) return "unknown";
  return admission.claim(sessionID, metadata?.parentID)
    ? "admitted"
    : "rejected";
}

/** The Prompt Ledger: the one owner of every prompt after Send. The store
 * holds custody; the scheduler decides; adapters only report facts. The sets
 * below track work in flight, never the prompt or its state. */
export function isFencedPendingActive(
  expiresAt: number | undefined,
  now: number,
): boolean {
  return expiresAt !== undefined && now <= expiresAt;
}

/** Convert a proven native withdrawal receipt into a ledger fact.
 * Never withdraws a locally-held prompt that has not left OTK. */
export function nativeWithdrawalFact(
  state: LedgerState,
  receipt: WithdrawReceipt,
  cancelled: LedgerFact = { type: "withdrawn", by: "native-cancel" },
): LedgerFact | undefined {
  if (receipt.state === "started") {
    return { type: "started", evidence: "native-promotion" };
  }
  if (receipt.state !== "withdrawn" && receipt.state !== "absent") {
    return undefined;
  }
  if (state.phase !== "accepted" && state.phase !== "unknown") {
    return undefined;
  }
  return cancelled;
}

/** Convert definite exact native absence into a ledger fact: human prompts
 * retain their draft for Edit/Recall, while accepted automation retires as
 * natively cancelled and never becomes a user draft. */
export function observedAbsenceFact(
  row: Pick<Row, "state" | "automation" | "origin">,
): LedgerFact | undefined {
  if (row.state.phase === "accepted") {
    return isNonHumanPrompt(row)
      ? { type: "withdrawn", by: "native-cancel" }
      : { type: "absent", reason: nativePromptAbsent };
  }
  if (row.state.phase === "unknown") {
    return { type: "absent", reason: nativePromptAbsent };
  }
  return undefined;
}

/** Decide whether `session.outbox.check` may query native, return a cached
 * absence verdict, or refuse because the ledger already holds another state. */
export function checkSubmissionEligibility(
  state: LedgerState | undefined,
): "check" | "absent" | "unavailable" {
  if (!state) return "check";
  if (
    state.phase === "settled" && state.reason === nativePromptAbsent ||
    state.phase === "withdrawn" && state.by === "native-cancel"
  ) {
    return "absent";
  }
  if (
    state.phase === "unknown" ||
    state.phase === "accepted" && state.evidence === "native-inbox"
  ) {
    return "check";
  }
  return "unavailable";
}

/** Passive exact observation concludes definite absence only after native
 * inbox custody was already established. An unknown handoff may still have
 * an in-flight POST, so only explicit Check send concludes it. */
export function shouldConcludeObservedAbsence(state: LedgerState): boolean {
  return state.phase === "accepted" && state.evidence === "native-inbox";
}

/** A reported native promotion always takes precedence over a stale absent
 * check read, preventing terminal failure on a prompt that already started. */
export function reconcileCheckedEvidence(
  evidence: PromptEvidence,
  messageID: string,
  promoted: boolean,
): PromptEvidence {
  return promoted && evidence.state === "absent"
    ? { state: "present", receipt: { messageID, state: "started" } }
    : evidence;
}

/** Human Stop keeps human drafts for durable Recall; automation retires as
 * natively cancelled and is never reclassified as a user draft. */
export function stopCancelledFact(
  row: Pick<Row, "automation" | "origin">,
): LedgerFact {
  return isNonHumanPrompt(row)
    ? { type: "withdrawn", by: "native-cancel" }
    : { type: "stopped", reason: stoppedBeforeStart };
}

export class PromptLedger implements FrameSource {
  readonly #store: PromptLedgerStore<LedgerState>;
  readonly #stop = new AbortController();
  readonly #sessions = new Set<string>();
  readonly #listeners = new Set<
    (sessionID: string, changes?: LedgerChanges) => void
  >();
  readonly #settlementListeners = new Set<(sessionID: string) => void>();
  readonly #runs = new Map<string, boolean>();
  /** Sessions with a handoff started and not yet answered. */
  readonly #handing = new Set<string>();
  readonly #stopping = new Map<string, number>();
  readonly #fencedPending = new Map<string, Map<string, number>>();
  readonly #handoffAbort = new Map<string, AbortController>();
  readonly #handoffTasks = new Map<string, Promise<void>>();
  readonly #handoffReason = new Map<string, "stop" | "recall">();
  readonly #handoffMessage = new Map<string, string>();
  readonly #observing = new Map<string, boolean>();
  readonly #generations = new Map<string, string>();
  readonly #hydrated = new Map<string, string>();
  /** Native blockers of held records, apart from their displayed reason. */
  readonly #blockers = new Map<string, HandoffBlock>();
  /** Bounded recheck timers when an already-idle session returned blocked. */
  readonly #rechecks = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #recheckAttempts = new Map<string, number>();
  /** Per session: how often its native activity evidence changed. */
  readonly #activity = new Map<string, number>();
  /** Prompts shown as Started until their session's run settles. */
  readonly #started = new Map<string, Set<string>>();
  readonly #unlisten: (() => void)[] = [];
  #automation?: AutomationHooks;
  readonly #invalidAutomation = new Set<string>();
  readonly #pendingAutomationSettlements: AutomationSettlement[] = [];
  #lane?: RequestCoordinator;
  #principal = "local";

  constructor(
    readonly rpc: RpcRegistry,
    readonly index: IndexStore,
    readonly diagnostic: (cause: unknown) => void = console.error,
    readonly preserveBranch?: PreservePromptBranch,
    readonly recheckDelays: readonly number[] = BLOCKER_RECHECK_DELAYS_MS,
  ) {
    this.#store = new PromptLedgerStore<LedgerState>(rpc.context.directStore());
    this.#store.db.write((tx) => {
      const expired = this.#store.withdrawExpiredAutomationOnStartup(tx);
      const uncertain = this.#store.recoverInterrupted(tx);
      for (const row of [...expired, ...uncertain]) {
        this.#automationSettled(row, row.state, tx);
      }
    });
    for (const id of this.#store.sessions()) this.#sessions.add(id);
    // Level-triggered: every session fact re-runs the decision.
    this.#unlisten.push(index.observe((entry, previous, delta) => {
      if (activityEvidence(entry) !== activityEvidence(previous)) {
        this.#activityChanged(entry.id, true);
      }
      if (delta || entry === previous) return;
      if (this.#sessions.has(entry.id)) this.#pulse(entry.id);
      let publish = false;
      if (this.#started.has(entry.id) && nativeIdle(entry)) {
        this.#started.delete(entry.id);
        publish = true;
      }
      if (
        !publish && this.#sessions.has(entry.id) &&
        nativeIdle(entry) !== nativeIdle(previous) &&
        this.#store.live(entry.id).some((row) =>
          row.state.phase === "accepted" &&
            row.state.evidence === "native-inbox" ||
          row.state.phase === "unknown" &&
            row.state.evidence === "not-in-history"
        )
      ) {
        publish = true;
      }
      if (publish) this.#publish(entry.id);
    }));
    this.#unlisten.push(rpc.migrating.observeRelease((ids) => {
      for (const id of ids) {
        if (this.#sessions.has(id)) this.#pulse(id);
      }
    }));
    this.#unlisten.push(
      rpc.observeSessionActivity(({ method, sessionID, resourceID }) => {
        if (method === "session.abort") this.withdrawAutomation(sessionID);
        else if (
          method === "session.prompt" || method === "session.outbox.enqueue"
        ) {
          if (!(resourceID && this.isAutomationPrompt(sessionID, resourceID))) {
            this.withdrawAutomation(sessionID);
          }
        }
      }),
    );
    this.register();
  }

  isAutomationPrompt(sessionID: string, messageID: string): boolean {
    return !!this.#store.get(sessionID, messageID)?.automation;
  }

  async #admitTarget(
    ctx: RpcContext,
    id: string,
    kind: "prompt" | "command" | "shell" = "prompt",
    signal?: AbortSignal,
  ): Promise<SessionTarget> {
    const target = ctx.sessionTarget(id);
    capability(
      target,
      kind === "command" ? "commands" : kind === "shell" ? "shell" : "prompt",
    );
    // Cold singleton targets can be proven from persistent evidence before
    // native inventory is ready. Both enqueue and peer sends use this fence.
    if (target.sessionAdmission && !target.sessionAdmission.owns(id)) {
      const verdict = admitKnownLedgerSession({
        sessionID: id,
        admission: target.sessionAdmission,
        metadata: this.index.getMetadata(id) ?? ctx.sessionMetadata?.(id),
        directory: ctx.sessionReads.directory,
        inLedger: this.#sessions.has(id) || this.#store.live(id).length > 0,
        db: this.#store.db,
      });
      assertPublicationActive(target.sessionAdmission, id);
      if (verdict === "rejected") {
        throw new HarnessError("session", "That session is not available.");
      }
      if (verdict === "unknown") {
        const reading = ctx.sessionReads.for(target).identities(
          [id],
          signal ?? ctx.execution?.signal,
        );
        const rows = await (ctx.execution?.wait?.(reading) ?? reading);
        assertPublicationActive(target.sessionAdmission, id);
        const row = rows.find((row) => row.id === id);
        if (!row) {
          throw new HarnessError("session", "That session is not available.");
        }
        assertSessionClaimed(target.sessionAdmission, row.id, row.parentID);
      }
    }
    return target;
  }

  async preparePeerTarget(
    sessionID: string,
    ctx: RpcContext = this.rpc.context,
    signal?: AbortSignal,
  ): Promise<PromptSelection> {
    const target = await this.#admitTarget(ctx, sessionID, "prompt", signal);
    const reading = ctx.sessionReads.for(target).getSession(
      sessionID,
      signal ?? ctx.execution?.signal ?? this.#stop.signal,
      "send",
    );
    const session = await (ctx.execution?.wait?.(reading) ?? reading);
    return session.selection ?? {};
  }

  /** The caller hashes and resolves native selection BEFORE entering StoreWrite. */
  admitPeerPromptInTx(input: PeerPrompt, tx: StoreWrite): PeerPromptReceipt {
    const existing =
      (input.origin.idempotencyKey
        ? this.#store.findPeerByIdempotency(
          input.sessionID,
          input.origin.senderSessionID,
          input.origin.idempotencyKey,
        )
        : undefined) ?? this.#store.get(input.sessionID, input.messageID);
    if (existing) {
      if (
        existing.origin?.kind !== "peer" || existing.kind !== "prompt" ||
        existing.origin.senderSessionID !== input.origin.senderSessionID ||
        existing.fingerprint !== input.fingerprint ||
        existing.origin.messageKind !== input.origin.messageKind
      ) {
        throw new HarnessError(
          "request.conflict",
          "That peer message identity already has different input.",
        );
      }
      return {
        targetSessionID: input.sessionID,
        messageID: existing.messageID,
        state: existing.state,
        deduplicated: true,
      };
    }
    const body: OutboxPrompt = {
      sessionID: input.sessionID,
      messageID: input.messageID,
      mode: "normal",
      delivery: input.delivery,
      parts: [{ kind: "text", text: input.text }],
      ...input.selection,
      selectionEdits: [],
    };
    let state = this.#store.admit({
      sessionID: input.sessionID,
      messageID: input.messageID,
      intent: input.delivery,
      kind: "prompt",
      createdAt: Date.now(),
      fingerprint: input.fingerprint,
      payload: canonicalRequest(body),
      origin: input.origin,
    }, tx);
    if (!state) {
      throw new HarnessError(
        "request.conflict",
        "Peer message identity conflict.",
      );
    }
    const fenced = this.#consumeFencedPending(input.sessionID, input.messageID);
    let settled: OutboxFrame["settled"];
    if ((this.#stopping.has(input.sessionID) || fenced) && ledgerLocal(state)) {
      const row = this.#store.get(input.sessionID, input.messageID)!;
      const fact = stopCancelledFact(row);
      this.#write(row, fact, tx);
      state = ledgerTransition(state, fact);
      settled = [{ messageID: input.messageID, state }];
    }
    this.#after(tx, input.sessionID, settled);
    return {
      targetSessionID: input.sessionID,
      messageID: input.messageID,
      state,
    };
  }

  peerMessageStatus(
    targetSessionID: string,
    messageID: string,
    senderSessionID?: string,
  ): PeerPromptReceipt | null {
    const row = this.#store.get(targetSessionID, messageID);
    if (
      row?.origin?.kind !== "peer" ||
      senderSessionID !== undefined &&
        row.origin.senderSessionID !== senderSessionID
    ) return null;
    return { targetSessionID, messageID, state: row.state };
  }

  async checkPeerMessage(
    targetSessionID: string,
    messageID: string,
    senderSessionID: string | undefined,
    signal: AbortSignal,
    wait: <T>(read: Promise<T>) => Promise<T> = (read) => read,
  ): Promise<PeerPromptReceipt | null> {
    const status = this.peerMessageStatus(
      targetSessionID,
      messageID,
      senderSessionID,
    );
    if (!status) return null;
    if (checkSubmissionEligibility(status.state) === "check") {
      await this.#checkSubmission(
        { sessionID: targetSessionID, messageID },
        signal,
        wait,
      );
    }
    return this.peerMessageStatus(targetSessionID, messageID, senderSessionID);
  }

  /** The plugin feature supplies authoritative synchronous evidence, never a
   * Worker promise. Admission is fail-closed until this port is bound. */
  bindAutomation(hooks: AutomationHooks): () => void {
    this.#automation = hooks;
    for (const event of this.#pendingAutomationSettlements.splice(0)) {
      hooks.onAutomationSettled?.(event);
    }
    return () => {
      if (this.#automation === hooks) this.#automation = undefined;
    };
  }

  #validAutomation(
    row: Pick<Row, "sessionID" | "messageID" | "automation">,
    initial: boolean,
  ): boolean {
    const automation = row.automation;
    if (
      !automation || this.#stop.signal.aborted ||
      this.#invalidAutomation.has(blockKey(row.sessionID, row.messageID)) ||
      this.rpc.migrating.isMigrating(row.sessionID) ||
      !this.rpc.harnessConnected(this.index.projectInstance(row.sessionID))
    ) return false;
    let target: SessionTarget;
    try {
      target = this.rpc.context.sessionTarget(row.sessionID);
    } catch {
      return false;
    }
    if (
      target.available === false || target.sessionAdmission?.active() === false
    ) return false;
    const policy = new PluginPolicyStore(this.#store.db);
    const current = policy.policy(automation.source, automation.pluginId);
    if (this.#automation?.policyRevision) {
      if (
        this.#automation.policyRevision(
          automation.source,
          automation.pluginId,
        ) !== automation.policyRevision
      ) return false;
    } else if (
      !(current?.enabled ?? automation.source === "builtin") ||
      (current?.revision ?? 0) !== automation.policyRevision ||
      automation.source === "builtin" &&
        policy.policy("user", automation.pluginId)?.enabled
    ) return false;
    const control = policy.controls(row.sessionID).find((control) =>
      control.source === automation.source &&
      control.pluginId === automation.pluginId &&
      control.controlId === automation.controlId
    );
    if (!control?.enabled || control.revision !== automation.controlRevision) {
      return false;
    }
    if (
      this.#store.live(row.sessionID).some((other) =>
        other.messageID !== row.messageID &&
        activeAutomationCompetitor(other.state)
      )
    ) return false;
    return automationEvidenceValid(
      this.#automation?.snapshot(row.sessionID),
      this.index.getMetadata(row.sessionID),
      automation.settledTerminal,
      initial ? undefined : row.messageID,
    );
  }

  /** Joins plugin state CAS + effect identity + ledger custody in the caller's
   * ONE synchronous SQLite transaction. Only the trusted host calls this. */
  admitPluginPromptInTx(
    input: PluginPrompt,
    tx: StoreWrite,
  ): PluginPromptAdmission {
    return this.#store.db.write(() => {
      if (
        !/^msg_[a-zA-Z0-9]{20,40}$/.test(input.messageID) ||
        !input.text.trim() || input.origin.source !== input.automation.source ||
        input.origin.pluginId !== input.automation.pluginId ||
        !this.#validAutomation(input, true)
      ) {
        return {
          ok: false,
          code: "rejected",
          message: "The settled occurrence is no longer deliverable.",
        };
      }
      if (
        this.#delivery(input.sessionID).queue === "after-idle" &&
        (!input.selection.agent || !input.selection.model)
      ) {
        return {
          ok: false,
          code: "selection-unknown",
          message: "The session's current native selection is unknown.",
        };
      }
      const body = pluginPromptPayload(input);
      const state = this.#store.admit({
        sessionID: input.sessionID,
        messageID: input.messageID,
        intent: "queue",
        kind: "prompt",
        createdAt: Date.now(),
        ...body,
        origin: input.origin,
        automation: input.automation,
      }, tx);
      if (!state) {
        return {
          ok: false,
          code: "rejected",
          message: "Prompt identity conflict.",
        };
      }
      this.#after(tx, input.sessionID);
      return { ok: true, messageID: input.messageID, state };
    }, tx);
  }

  /** Off and Stop expire only undelivered automation, never human drafts.
   * A handed row is fenced, not falsely described as natively cancelled. */
  withdrawAutomation(
    sessionID: string,
    filter: Partial<
      Pick<PluginPromptAutomation, "source" | "pluginId" | "controlId">
    > = {},
    tx?: StoreWrite,
  ): void {
    this.#store.db.write((scope) => {
      for (const row of this.#store.live(sessionID)) {
        if (!automationMatches(row, filter)) continue;
        if (
          row.state.phase === "handed" && row.state.evidence === "in-flight"
        ) {
          this.#store.db.afterCommit(scope, () => {
            this.#invalidAutomation.add(blockKey(sessionID, row.messageID));
          });
        } else if (ledgerLocal(row.state)) {
          this.#write(row, { type: "withdrawn", by: "expired" }, scope);
        }
      }
      this.#after(scope, sessionID);
    }, tx);
  }

  #automationSettled(row: Row, next: LedgerState, tx: StoreWrite): void {
    const state = row.automation && automationSettlementState(next);
    if (!state || !row.automation) return;
    const at = Date.now();
    new PluginPolicyStore(this.#store.db).settleEffect(
      row.messageID,
      state,
      at,
      tx,
    );
    const event: AutomationSettlement = {
      source: row.automation.source,
      pluginId: row.automation.pluginId,
      occurrenceKey: row.automation.occurrenceKey,
      sessionID: row.sessionID,
      messageID: row.messageID,
      state,
      at,
    };
    this.#store.db.afterCommit(tx, () => {
      if (this.#automation) this.#automation.onAutomationSettled?.(event);
      else this.#pendingAutomationSettlements.push(event);
    });
  }

  /** A proven no-effect deferral must precede expiry of a handed row. */
  #expireAutomation(row: Row, deferred = false): void {
    this.#store.db.write((tx) => {
      if (deferred) {
        this.#write(row, { type: "deferred", reason: "session-operation" }, tx);
      }
      const current = this.#store.get(row.sessionID, row.messageID);
      if (current && ledgerLocal(current.state)) {
        this.#write(current, { type: "withdrawn", by: "expired" }, tx);
        this.#after(tx, row.sessionID, [{
          messageID: row.messageID,
          state: { phase: "withdrawn", by: "expired" },
        }]);
      }
    });
  }

  #activityChanged(id: string, external = false): void {
    this.#activity.set(id, (this.#activity.get(id) ?? 0) + 1);
    if (external) {
      let cancelled = false;
      for (
        const key of new Set([
          ...this.#rechecks.keys(),
          ...this.#recheckAttempts.keys(),
        ])
      ) {
        if (key.startsWith(`${id}\n`)) {
          if (this.#rechecks.has(key)) cancelled = true;
          this.#cancelRecheck(key, true);
        }
      }
      if (cancelled && this.#sessions.has(id)) this.#pulse(id);
    }
  }

  /** The one decision for a record, from the session's current facts and its
   * remembered blocker. The lane rechecks it with the same inputs. */
  #decide(
    id: string,
    rows: readonly Row[],
    position: number,
    available: boolean,
  ) {
    const row = rows[position];
    const blocker = this.#blockers.get(blockKey(id, row.messageID));
    function schedulingRecord(value: Row) {
      return { ...value, automation: !!value.automation };
    }
    return decideDelivery(
      { ...schedulingRecord(row), ...(blocker ? { blocker } : {}) },
      rows.slice(0, position).map(schedulingRecord),
      this.#delivery(id),
      {
        connected: this.rpc.harnessConnected(this.index.projectInstance(id)),
        available,
        metadata: this.index.getMetadata(id),
        activityRevision: this.#activity.get(id) ?? 0,
        ...(row.automation
          ? { automationEligible: this.#validAutomation(row, true) }
          : {}),
      },
    );
  }

  /** Forget blockers of records no longer held here; preserve recheck attempt
   * counts while a record stays live in `rows` (including while `handed`) so
   * the bounded recheck budget is enforced across `waiting -> handed -> waiting`
   * cycles. */
  #forgetBlockers(id: string, rows: readonly Row[]): void {
    const held = new Set(
      rows.filter(({ state }) => ledgerLocal(state)).map(({ messageID }) =>
        blockKey(id, messageID)
      ),
    );
    const live = new Set(
      rows.map(({ messageID }) => blockKey(id, messageID)),
    );
    for (const key of this.#blockers.keys()) {
      if (key.startsWith(`${id}\n`) && !held.has(key)) {
        this.#blockers.delete(key);
        this.#cancelRecheck(key, !live.has(key));
      }
    }
    for (const key of this.#rechecks.keys()) {
      if (key.startsWith(`${id}\n`) && !held.has(key)) {
        this.#cancelRecheck(key, !live.has(key));
      }
    }
    for (const key of this.#recheckAttempts.keys()) {
      if (key.startsWith(`${id}\n`) && !live.has(key)) {
        this.#cancelRecheck(key, true);
      }
    }
  }

  #cancelRecheck(key: string, resetAttempts = false): void {
    const timer = this.#rechecks.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#rechecks.delete(key);
    }
    if (resetAttempts) this.#recheckAttempts.delete(key);
  }

  #scheduleBlockerRecheck(
    id: string,
    messageID: string,
    block: HandoffBlock,
  ): void {
    if (this.#stop.signal.aborted) return;
    const key = blockKey(id, messageID);
    const facts = {
      metadata: this.index.getMetadata(id),
      activityRevision: this.#activity.get(id) ?? 0,
    };
    const attempts = this.#recheckAttempts.get(key) ?? 0;
    const delay = nextBlockerRecheckDelay(
      block,
      facts,
      attempts,
      this.recheckDelays,
    );
    if (delay === undefined) {
      this.#cancelRecheck(key);
      return;
    }
    if (this.#rechecks.has(key)) return;
    const timer = setTimeout(() => {
      this.#rechecks.delete(key);
      if (this.#stop.signal.aborted) return;
      if (this.#blockers.get(key) !== block) return;
      if (!promptSelectionIdle(this.index.getMetadata(id))) return;
      this.#recheckAttempts.set(key, attempts + 1);
      this.#activityChanged(id);
      this.#pulse(id);
    }, delay);
    this.#rechecks.set(key, timer);
  }

  retained(): string[] {
    return [...this.#sessions];
  }
  wake(instance: string, generation: string): void {
    if (this.#generations.get(instance) === generation) return;
    this.#generations.set(instance, generation);
    for (const id of this.#sessions) {
      if (this.index.projectInstance(id) === instance) this.#pulse(id);
    }
  }
  start(lane: RequestCoordinator, principal: string): void {
    this.#lane = lane;
    this.#principal = principal;
    const onSessionEffectSettled = (owner: string, sessionID: string) => {
      if (owner === this.#principal) this.#pulse(sessionID);
    };
    this.#unlisten.push(
      lane.listenSessionEffectSettled(onSessionEffectSettled),
    );
    for (const id of this.#sessions) this.#pulse(id);
  }
  storageRecovered(): void {
    for (const id of this.#sessions) this.#pulse(id);
  }
  /** Whether this session has any queued, waiting, or in-flight prompt handoff. */
  hasPending(sessionID: string): boolean {
    return this.#handing.has(sessionID) ||
      this.#store.live(sessionID).length > 0;
  }

  /** Observe when a session's queued/in-flight prompt ledger activity settles. */
  observeSettlement(listener: (sessionID: string) => void): () => void {
    this.#settlementListeners.add(listener);
    return () => this.#settlementListeners.delete(listener);
  }

  close(): void {
    this.#stop.abort();
    for (const controller of this.#handoffAbort.values()) controller.abort();
    this.#stopping.clear();
    this.#fencedPending.clear();
    this.#handoffAbort.clear();
    this.#handoffTasks.clear();
    this.#handoffReason.clear();
    this.#handoffMessage.clear();
    for (const timer of this.#rechecks.values()) clearTimeout(timer);
    this.#rechecks.clear();
    this.#recheckAttempts.clear();
    for (const stop of this.#unlisten) stop();
    this.#listeners.clear();
    this.#settlementListeners.clear();
    this.#automation = undefined;
    this.#pendingAutomationSettlements.length = 0;
    this.#invalidAutomation.clear();
    this.#hydrated.clear();
  }
  listen(_listener: (frame: ServerFrame) => void): () => void {
    return () => {};
  }
  /** Native content of a retained session: exact admission and start facts. */
  content(sessionID: string, event: ContentOp): void {
    if (!this.#sessions.has(sessionID) || this.#stop.signal.aborted) return;
    const delivery = this.#delivery(sessionID);
    const found = contentFact(event, delivery);
    const row = found && this.#store.get(sessionID, found.messageID);
    if (found && row) this.#apply(row, found.fact);
    const inboxChanged = event.op === "message.remove" ||
      event.op === "message.upsert" && event.message.role === "user";
    // Only a native inbox can hold work ahead of a selection change.
    if (delivery.queue === "native" && inboxCleared(event)) {
      this.#activityChanged(sessionID, true);
    }
    if (inboxChanged) this.#pulse(sessionID);
  }
  open(view: () => ViewLease): FrameSource {
    return {
      snapshot: () => this.frame(view().selected ?? null),
      listen: (listener) => {
        const snapshot = (id: string) => this.frame(id);
        function send(id: string, changes?: LedgerChanges) {
          if (id === view().selected) {
            listener({ ...snapshot(id), ...changes });
          }
        }
        this.#listeners.add(send);
        return () => this.#listeners.delete(send);
      },
    };
  }
  frame(id: string | null): OutboxFrame {
    if (!id) return { t: "session.outbox", sessionID: id, items: [] };
    const facts = this.#facts(id);
    const live = this.#sessions.has(id) ? this.#store.live(id) : [];
    // A prompt that started stays visible as Started until its run settles.
    const started = [...this.#started.get(id) ?? []].flatMap((messageID) => {
      const row = this.#store.get(id, messageID);
      return row?.state.phase === "started" ? [row] : [];
    });
    return {
      t: "session.outbox",
      sessionID: id,
      items: [...live, ...started].map((row) => this.#item(row, facts)),
    };
  }

  #item(row: Row, facts = this.#facts(row.sessionID)) {
    const input = row.payloadRef ? this.#unpack(row) : undefined;
    return ledgerItem(
      row,
      input ? ledgerInputParts(input) : [],
      facts,
      this.#store.successor(row.sessionID, row.messageID),
      ledgerSelection(input),
    );
  }

  #facts(id: string): ProjectionFacts {
    return {
      idle: this.#idle(id),
      checkable: this.#supportsExactCheck(id),
      delivery: this.#delivery(id),
    };
  }

  #supportsExactCheck(id: string): boolean {
    try {
      return !!this.rpc.context.sessionTarget(id).harness.capabilities.prompt
        ?.checkSubmission;
    } catch {
      return false;
    }
  }

  #delivery(id: string): PromptDeliveryCapability {
    try {
      return this.rpc.context.sessionTarget(id).harness.capabilities.prompt
        ?.delivery ?? localPromptDelivery;
    } catch {
      return localPromptDelivery;
    }
  }

  #status(target: OutboxID): OutboxStatus | null {
    const row = this.#store.get(target.sessionID, target.messageID);
    if (!row) return null;
    return ledgerStatus(row, row.payloadRef ? this.#item(row) : undefined);
  }

  /** Load reconciliation observes existing custody without changing a record. */
  readonly storageEvidence = {
    outbox: (id: OutboxID) => this.#status(id),
    prompt: (id: OutboxID, signal?: AbortSignal) =>
      this.#storagePromptEvidence(id, signal),
  };
  async #storagePromptEvidence(
    id: OutboxID,
    signal?: AbortSignal,
  ): Promise<PromptEvidence> {
    const current = signal
      ? AbortSignal.any([signal, this.#stop.signal])
      : this.#stop.signal;
    const exact = await this.#exactEvidence(id, current);
    if (exact.state !== "unsupported") return exact;
    // V1 can prove a historical user row, but not a negative inbox receipt.
    try {
      const receipt = await this.rpc.context.sessionTarget(id.sessionID).harness
        .capabilities.prompt
        ?.findSubmission?.(id.sessionID, id.messageID, current);
      return receipt?.messageID === id.messageID
        ? { state: "present", receipt }
        : exact;
    } catch (error) {
      current.throwIfAborted();
      return error instanceof OperationFailure && error.facts?.status === 404
        ? exact
        : { state: "unavailable" };
    }
  }

  register(): void {
    const rpc = this.rpc, db = this.#store.db;
    rpc.register("session.outbox.enqueue", {
      legacyCapability: "prompt",
      execution: localExecution(scope, enqueued),
      params: ledgerInput,
      handler: async (ctx, input) => {
        const kind = ledgerKind(input);
        await this.#admitTarget(ctx, input.sessionID, kind);
        const { afterRecall, ...rest } = input;
        const { branchScope, branchConsent, ...body } = rest as OutboxPrompt;
        const payload = canonicalRequest(body);
        const fingerprint = await requestFingerprint(canonicalRequest(input));
        const owner = branchScope && {
          ...branchScope,
          principal: ctx.execution?.principal ?? this.#principal,
          profile: await sha256(branchScope.profile),
        };
        return localWrite(ctx, (tx) => {
          let state = this.#store.admit({
            ...scope(input),
            messageID: input.messageID,
            intent:
              kind === "prompt" && (input as OutboxPrompt).delivery === "steer"
                ? "steer"
                : "queue",
            kind,
            createdAt: Date.now(),
            payload,
            fingerprint,
            branchScope: owner,
            consentBoundary: branchConsent,
            afterRecall,
          }, tx);
          if (!state) {
            throw new HarnessError(
              "request.conflict",
              "That prompt identity already has different input.",
            );
          }
          const fenced = this.#consumeFencedPending(
            input.sessionID,
            input.messageID,
          );
          if (
            (this.#stopping.has(input.sessionID) || fenced) &&
            ledgerLocal(state)
          ) {
            const row = this.#store.get(input.sessionID, input.messageID)!;
            const stop = {
              type: "stopped",
              reason: stoppedBeforeStart,
            } as const;
            this.#write(row, stop, tx);
            state = ledgerTransition(state, stop);
          }
          this.withdrawAutomation(input.sessionID, {}, tx);
          db.afterCommit(
            tx,
            () =>
              rpc.notifySessionActivity(
                "session.outbox.enqueue",
                input.sessionID,
                input.messageID,
              ),
          );
          this.#after(tx, input.sessionID);
          return { messageID: input.messageID, state };
        }, enqueued);
      },
    });
    rpc.register("session.outbox.consent", {
      legacyCapability: "prompt",
      params(p) {
        return { ...identity(p), boundary: text(p, "boundary")! };
      },
      execution: localExecution(scope, retried),
      handler: (ctx, target) =>
        localWrite(ctx, (tx) => {
          const row = this.#store.get(target.sessionID, target.messageID);
          const queued = !!row && !isNonHumanPrompt(row) &&
            row.blockedBoundary === target.boundary &&
            this.#write(row, { type: "requeue" }, tx, {
              expect: target.boundary,
            });
          if (queued) this.#after(tx, target.sessionID);
          return { queued };
        }, retried),
    });
    rpc.register("session.outbox.input", {
      legacyCapability: "prompt",
      params: identity,
      execution: readExecution(scope),
      handler: (_, target) => {
        const row = this.#store.get(target.sessionID, target.messageID);
        return row?.payloadRef && this.#recallable(row)
          ? this.#unpack(row)
          : null;
      },
    });
    rpc.register("session.outbox.status", {
      legacyCapability: "prompt",
      params: identity,
      execution: readExecution(scope),
      handler: (_, target) => this.#status(target),
    });
    rpc.register("session.outbox.check", {
      legacyCapability: "prompt",
      params: identity,
      execution: readExecution(scope),
      handler: (ctx, id) =>
        this.#checkSubmission(
          id,
          ctx.execution?.signal ?? this.#stop.signal,
          (read) => ctx.execution?.wait?.(read) ?? read,
        ),
    });
    rpc.register("session.outbox.stopped", {
      legacyCapability: "prompt",
      params: (p) => ({ sessionID: sessionID(p)! }),
      execution: readExecution(({ sessionID }) => ({ sessionID })),
      handler: (_, { sessionID }) =>
        this.#store.live(sessionID)
          .filter((row) =>
            !isNonHumanPrompt(row) && row.state.phase === "settled" &&
            row.state.reason === stoppedBeforeStart
          )
          .map(({ messageID }) => messageID),
    });
    rpc.register("session.outbox.recall", {
      legacyCapability: "prompt",
      params: (p) => {
        const target = identity(p);
        if (p.additional !== undefined && !Array.isArray(p.additional)) {
          throw new HarnessError("params", "Invalid recall identities");
        }
        const additional = (p.additional ?? []).map((messageID: unknown) =>
          identity({ sessionID: target.sessionID, messageID }).messageID
        );
        return {
          ...target,
          messages: [...new Set([target.messageID, ...additional])],
        };
      },
      execution: localExecution(scope, recalled),
      handler: async (ctx, target) => {
        const rows = () =>
          target.messages.flatMap((messageID) => {
            const row = this.#store.get(target.sessionID, messageID);
            return row ? [row] : [];
          });
        const recalledAlready = (row: Row) =>
          row.state.phase === "withdrawn" && row.state.by !== "discard";
        let current = rows();
        if (
          current.length !== target.messages.length ||
          current.some(isNonHumanPrompt)
        ) {
          return { recalled: false };
        }
        // A replayed Recall finds its own completed withdrawal.
        if (current.every(recalledAlready)) return { recalled: true };
        const wait = <T>(work: Promise<T>) =>
          ctx.execution?.wait?.(work) ?? work;
        const inFlight = current.filter((row) =>
          row.state.phase === "handed" && row.state.evidence === "in-flight"
        ).map((row) => row.messageID);
        if (inFlight.length) {
          const task = this.#handoffTasks.get(target.sessionID);
          if (task) {
            if (
              target.messages.includes(
                this.#handoffMessage.get(target.sessionID) ?? "",
              )
            ) {
              if (!this.#handoffReason.has(target.sessionID)) {
                this.#handoffReason.set(target.sessionID, "recall");
              }
              this.#handoffAbort.get(target.sessionID)?.abort(
                new DOMException("Recalled before start", "AbortError"),
              );
            }
            await wait(task);
          }
          current = rows();
          if (current.every(recalledAlready)) return { recalled: true };
        }
        const pending = current.filter((row) =>
          row.state.phase === "accepted" && this.#recallable(row) ||
          row.state.phase === "unknown" && inFlight.includes(row.messageID)
        );
        for (const row of pending) await wait(this.#withdrawNative(row));
        current = rows();
        if (current.every(recalledAlready)) {
          return localWrite(ctx, () => ({ recalled: true }), recalled);
        }
        return localWrite(ctx, (tx) => {
          current = rows().filter((row) => !recalledAlready(row));
          if (
            current.some((row) =>
              !this.#recallable(row) || row.state.phase === "accepted" ||
              row.state.phase === "handed"
            )
          ) return { recalled: false };
          for (const row of current) {
            this.#write(row, { type: "withdrawn", by: "recall" }, tx);
            this.#fencedPending.get(target.sessionID)?.delete(row.messageID);
          }
          this.#after(
            tx,
            target.sessionID,
            current.map(({ messageID, state }) => ({
              messageID,
              state: ledgerTransition(state, {
                type: "withdrawn",
                by: "recall",
              }),
            })),
          );
          return { recalled: true };
        }, recalled);
      },
    });
    rpc.register("session.outbox.retry", {
      legacyCapability: "prompt",
      params: identity,
      execution: localExecution(scope, retried),
      handler: async (ctx, target) => {
        const row = this.#store.get(target.sessionID, target.messageID);
        if (!row?.payloadRef || !this.#resendable(row)) {
          return { queued: false };
        }
        // Send again is a new intent, linked to the one whose delivery is
        // unknown. Its input never reuses the original native identity.
        const messageID = ascendingID("msg");
        const input = { ...this.#unpack(row), messageID };
        const payload = canonicalRequest(input);
        const fingerprint = await requestFingerprint(payload);
        return localWrite(ctx, (tx) => {
          const current = this.#store.get(target.sessionID, target.messageID);
          if (!current || !this.#resendable(current)) return { queued: false };
          this.#store.admit({
            sessionID: target.sessionID,
            messageID,
            intent: row.intent,
            kind: row.kind,
            createdAt: Date.now(),
            payload,
            fingerprint,
            linkedTo: row.messageID,
          }, tx);
          this.#after(tx, target.sessionID);
          return { queued: true, messageID };
        }, retried);
      },
    });
    if (db.availability.status().degraded) this.storageRecovered();
  }

  /** Retire dispatch eligibility before the native abort can publish idle,
   * and cancel native pending prompts by exact ID (promotion may win). The
   * input stays for the normal durable Recall handoff. Runs inside the
   * session's own native effect, so it does not take the ledger lane. */
  beginStop(id: string, pendingMessageIDs?: readonly string[]): void {
    const previous = this.#stopping.get(id) ?? 0;
    this.#stopping.set(id, previous + 1);
    try {
      const now = Date.now();
      for (const [session, pending] of this.#fencedPending) {
        for (const [message, expiry] of pending) {
          if (!isFencedPendingActive(expiry, now)) pending.delete(message);
        }
        if (!pending.size) this.#fencedPending.delete(session);
      }
      const pending = this.#fencedPending.get(id) ?? new Map<string, number>();
      for (const message of pendingMessageIDs ?? []) {
        const row = this.#store.get(id, message);
        if (!row || !ledgerFinal(row.state)) pending.set(message, now + 30_000);
      }
      if (pending.size) this.#fencedPending.set(id, pending);
      for (const row of this.#store.live(id)) {
        this.#cancelRecheck(blockKey(id, row.messageID));
      }
      this.withdrawAutomation(id);
      this.#abortHandoff(id, "stop");
    } catch (error) {
      if (previous > 0) this.#stopping.set(id, previous);
      else this.#stopping.delete(id);
      throw error;
    }
  }

  #abortHandoff(id: string, reason: "stop" | "recall"): void {
    const controller = this.#handoffAbort.get(id);
    if (!controller) return;
    this.#handoffReason.set(id, reason);
    controller.abort(new DOMException("Stopped before start", "AbortError"));
  }

  #consumeFencedPending(id: string, message: string): boolean {
    const pending = this.#fencedPending.get(id);
    const expiry = pending?.get(message);
    pending?.delete(message);
    if (!pending?.size) this.#fencedPending.delete(id);
    return isFencedPendingActive(expiry, Date.now());
  }

  #stopLocal(id: string): void {
    this.#store.db.write((tx) => {
      const settled: { messageID: string; state: LedgerState }[] = [];
      for (const row of this.#store.live(id)) {
        if (ledgerLocal(row.state)) {
          const fact: LedgerFact = row.automation
            ? { type: "withdrawn", by: "expired" }
            : stopCancelledFact(row);
          if (this.#write(row, fact, tx) && fact.type === "withdrawn") {
            settled.push({
              messageID: row.messageID,
              state: ledgerTransition(row.state, fact),
            });
          }
        }
      }
      this.#after(tx, id, settled.length ? settled : undefined);
    });
  }

  async stopPending(
    id: string,
    pendingMessageIDs?: readonly string[],
  ): Promise<void> {
    const ownsBarrier = !this.#stopping.has(id);
    if (ownsBarrier) this.beginStop(id, pendingMessageIDs);
    try {
      this.withdrawAutomation(id);
      this.#stopLocal(id);
      const inFlight = this.#handoffMessage.get(id);
      this.#abortHandoff(id, "stop");
      await this.#handoffTasks.get(id);
      this.#stopLocal(id);
      await this.#cancelNativePendingForStop(id, inFlight);
    } finally {
      if (ownsBarrier) this.finishStop(id);
    }
  }

  async #cancelNativePendingForStop(
    id: string,
    inFlight?: string,
    sweep = false,
  ): Promise<void> {
    const delivery = this.#delivery(id);
    const candidates = this.#store.live(id);
    if (inFlight && !candidates.some((row) => row.messageID === inFlight)) {
      const row = this.#store.get(id, inFlight);
      if (row && row.state.phase === "unknown") candidates.push(row);
    }
    for (const row of candidates) {
      if (
        ledgerNativeCancellable(row.state, delivery) ||
        row.state.phase === "unknown" && (row.messageID === inFlight ||
            sweep && this.#fencedPending.get(id)?.has(row.messageID))
      ) {
        try {
          await this.#withdrawNative(row, stopCancelledFact(row), false);
        } catch (cause) {
          this.diagnostic(cause);
        }
      }
    }
  }

  async sweepPendingAfterAbort(id: string): Promise<void> {
    await this.#handoffTasks.get(id);
    this.#stopLocal(id);
    await this.#cancelNativePendingForStop(id, undefined, true);
  }

  finishStop(id: string): void {
    const remaining = (this.#stopping.get(id) ?? 1) - 1;
    if (remaining > 0) this.#stopping.set(id, remaining);
    else this.#stopping.delete(id);
    const pending = this.#fencedPending.get(id);
    for (const message of pending?.keys() ?? []) {
      if (this.#store.get(id, message)) pending!.delete(message);
    }
    if (!pending?.size) this.#fencedPending.delete(id);
    if (!this.#stopping.has(id) && this.#sessions.has(id)) this.#pulse(id);
  }

  /** Reconcile a proven native withdrawal receipt from `session.withdraw`
   * into the ledger so accepted custody never outlives native removal. */
  recordNativeWithdrawal(
    sessionID: string,
    messageID: string,
    receipt: WithdrawReceipt,
  ): void {
    if (this.#stop.signal.aborted) return;
    const row = this.#store.get(sessionID, messageID);
    if (!row) return;
    const fact = nativeWithdrawalFact(row.state, receipt);
    if (fact) this.#apply(row, fact);
  }

  #unpack(row: Row): OutboxInput {
    return parseJson(this.#store.readPayload(row)) as OutboxInput;
  }
  /** An explicit Send again is offered only where delivery stays unknown
   * without an exact native check, and only once. */
  #resendable(row: Row): boolean {
    return !isNonHumanPrompt(row) && ledgerResendable(
      row.state,
      this.#facts(row.sessionID),
      this.#store.successor(row.sessionID, row.messageID),
    );
  }
  #recallable(row: Row): boolean {
    return !isNonHumanPrompt(row) &&
      ledgerRecallable(row.state, this.#facts(row.sessionID));
  }

  /** Cancel an exact native pending input in the session's own lane, after
   * any handoff in flight. Promotion may win the race: then it started. */
  async #withdrawNative(
    row: Row,
    cancelled: LedgerFact = { type: "withdrawn", by: "native-cancel" },
    lane = true,
  ): Promise<void> {
    const target = this.rpc.context.sessionTarget(row.sessionID);
    const port = capability(target, "prompt");
    if (!port.withdraw) return;
    const withdraw = () => port.withdraw!(row.sessionID, row.messageID);
    const receipt = this.#lane && lane
      ? await this.#lane.sessionEffect(
        this.#principal,
        row.sessionID,
        this.#stop.signal,
        withdraw,
      )
      : await withdraw();
    const latest = this.#store.get(row.sessionID, row.messageID);
    if (!latest) return;
    const fact = nativeWithdrawalFact(latest.state, receipt, cancelled);
    if (fact) this.#apply(latest, fact);
  }
  #idle(id: string): boolean {
    return this.rpc.harnessConnected(this.index.projectInstance(id)) &&
      nativeIdle(this.index.getMetadata(id));
  }
  #after(tx: StoreWrite, id: string, settled?: OutboxFrame["settled"]): void {
    this.#store.db.afterCommit(tx, () => {
      this.#publish(id, settled ? { settled } : undefined);
      this.#pulse(id);
    });
  }
  #publish(id: string, changes?: LedgerChanges): void {
    if (this.#stop.signal.aborted) return;
    if (this.#store.live(id).length) this.#sessions.add(id);
    else {
      this.#sessions.delete(id);
      this.#hydrated.delete(id);
    }
    for (const listener of this.#listeners) listener(id, changes);
    if (!this.hasPending(id)) {
      for (const listener of this.#settlementListeners) listener(id);
    }
  }

  /** Apply one fact to the stored record inside a caller's write. */
  #write(
    row: Row,
    fact: LedgerFact,
    tx?: StoreWrite,
    boundary?: { bind?: string; expect?: string },
  ): boolean {
    const next = ledgerTransition(row.state, fact);
    if (same(next, row.state) && !boundary?.bind) return false;
    return this.#store.db.write((scope) => {
      const changed = this.#store.apply(row, next, {
        // Native acceptance never reacquires an automation payload released
        // during uncertainty; its attribution and receipt remain durable.
        release: row.payloadRef === null || ledgerFinal(next) ||
          isNonHumanPrompt(row) && nonHumanReleasesPayload(next),
        ...boundary,
      }, scope);
      if (
        changed &&
        automationSettlementState(next) !== automationSettlementState(row.state)
      ) {
        this.#automationSettled(row, next, scope);
      }
      return changed;
    }, tx);
  }

  /** Apply one fact and publish what changed. */
  #apply(
    row: Row,
    fact: LedgerFact,
    rejection?: PublicFailure,
    boundary?: { bind: string },
  ): boolean {
    const next = ledgerTransition(row.state, fact);
    if (!this.#write(row, fact, undefined, boundary)) return false;
    // A record moving forward can release the next one; a hold cannot.
    if (fact.type !== "hold" && fact.type !== "deferred") {
      this.#pulse(row.sessionID);
    }
    if (next.phase === "started") {
      const shown = this.#started.get(row.sessionID) ?? new Set<string>();
      shown.add(row.messageID);
      this.#started.set(row.sessionID, shown);
    }
    const settled = next.phase === "withdrawn" ||
        next.phase === "settled" &&
          (next.result === "ok" || isNonHumanPrompt(row))
      ? [{ messageID: row.messageID, state: next }]
      : undefined;
    this.#publish(
      row.sessionID,
      settled
        ? { settled }
        : rejection
        ? { rejection: { messageID: row.messageID, failure: rejection } }
        : undefined,
    );
    return true;
  }

  #sameObservation(row: Row): boolean {
    const current = this.#store.get(row.sessionID, row.messageID);
    return !!current && same(current.state, row.state) &&
      current.fingerprint === row.fingerprint &&
      current.createdAt === row.createdAt;
  }

  #reportedPromotion(id: OutboxID, target?: SessionTarget): boolean {
    let resolved = target;
    if (!resolved) {
      try {
        resolved = this.rpc.context.sessionTarget(id.sessionID);
      } catch {
        return false;
      }
    }
    if (resolved.available === false) return false;
    return reportedPromotion(
      reportedReads(resolved.harness.core)?.deliveryFor({
        session: id.sessionID as SessionID,
        correlation: id.messageID,
      }),
      id.messageID,
    );
  }

  async #checkSubmission(
    id: OutboxID,
    signal: AbortSignal,
    wait: (read: Promise<PromptEvidence>) => Promise<PromptEvidence>,
  ): Promise<PromptEvidence> {
    const row = this.#store.get(id.sessionID, id.messageID);
    const eligibility = checkSubmissionEligibility(row?.state);
    if (eligibility !== "check") return { state: eligibility };
    const current = AbortSignal.any([signal, this.#stop.signal]);
    if (this.#reportedPromotion(id)) {
      current.throwIfAborted();
      const promotedEvidence: PromptEvidence = {
        state: "present",
        receipt: { messageID: id.messageID, state: "started" },
      };
      if (row) {
        if (!this.#sameObservation(row)) return { state: "unavailable" };
        this.#observed(row, promotedEvidence);
      } else if (this.#store.get(id.sessionID, id.messageID)) {
        return { state: "unavailable" };
      }
      return promotedEvidence;
    }
    const evidence = await wait(this.#exactEvidence(id, current));
    current.throwIfAborted();
    const resolved = reconcileCheckedEvidence(
      evidence,
      id.messageID,
      this.#reportedPromotion(id),
    );
    if (row) {
      if (!this.#sameObservation(row)) return { state: "unavailable" };
      this.#observed(row, resolved);
    } else if (this.#store.get(id.sessionID, id.messageID)) {
      return { state: "unavailable" };
    }
    return resolved;
  }

  /** Exact native evidence for one record. Unsupported or unavailable reads
   * never count as absence. */
  #observed(row: Row, evidence: PromptEvidence): void {
    if (evidence.state === "absent") {
      const fact = observedAbsenceFact(row);
      if (fact) this.#apply(row, fact);
    } else if (evidence.state === "present") {
      const { receipt } = evidence;
      this.#apply(
        row,
        receipt.state === "started"
          ? { type: "started", evidence: "native-promotion" }
          : {
            type: "admitted",
            evidence: "native-inbox",
            ...(receipt.ahead ? { ahead: receipt.ahead } : {}),
          },
      );
    }
  }

  async #exactEvidence(
    id: OutboxID,
    signal: AbortSignal,
    target?: SessionTarget,
  ): Promise<PromptEvidence> {
    try {
      target ??= this.rpc.context.sessionTarget(id.sessionID);
      if (target.available === false) return { state: "unavailable" };
      const port = target.harness.capabilities.prompt;
      if (!port?.checkSubmission) return { state: "unsupported" };
      const result = await port.checkSubmission(
        id.sessionID,
        id.messageID,
        signal,
      );
      return result.state === "present" &&
          result.receipt.messageID !== id.messageID
        ? { state: "unavailable" }
        : result;
    } catch {
      signal.throwIfAborted();
      return { state: "unavailable" };
    }
  }

  /** Records past OTK's own custody are resolved by exact native evidence:
   * an unknown handoff, a V1 acknowledgement awaiting its history row, and a
   * V2 inbox position. */
  #observe(row: Row, target: SessionTarget): void {
    const exact = !!target.harness.capabilities.prompt?.checkSubmission;
    const phase = row.state.phase;
    const wanted = exact
      ? phase === "unknown" || phase === "accepted"
      : phase === "unknown" || phase === "handed" &&
          row.state.evidence === "acknowledged" ||
        phase === "accepted";
    if (!wanted) return;
    const key = JSON.stringify([row.sessionID, row.messageID]);
    if (this.#observing.has(key)) {
      this.#observing.set(key, true);
      return;
    }
    this.#observing.set(key, false);
    const read = exact
      ? this.#observeExact(row, target)
      : this.#observeLegacyHistory(row, target);
    void read.catch((cause) => {
      if (!this.#stop.signal.aborted) this.diagnostic(cause);
    }).finally(() => {
      const dirty = this.#observing.get(key);
      this.#observing.delete(key);
      if (!dirty || this.#stop.signal.aborted) return;
      const next = this.#store.get(row.sessionID, row.messageID);
      if (next) this.#observe(next, target);
    });
  }

  async #observeExact(row: Row, target: SessionTarget) {
    const signal = this.#stop.signal;
    if (this.#reportedPromotion(row, target)) {
      signal.throwIfAborted();
      if (this.#sameObservation(row)) {
        this.#apply(row, { type: "started", evidence: "native-promotion" });
      }
      return;
    }
    const evidence = await this.#exactEvidence(row, signal, target);
    signal.throwIfAborted();
    if (!this.#sameObservation(row)) return;
    if (evidence.state === "absent") {
      if (this.#reportedPromotion(row, target)) {
        this.#apply(row, { type: "started", evidence: "native-promotion" });
        return;
      }
      if (!shouldConcludeObservedAbsence(row.state)) return;
    }
    this.#observed(row, evidence);
  }

  async #observeLegacyHistory(row: Row, target: SessionTarget) {
    const { sessionID: id, messageID } = row;
    const signal = this.#stop.signal;
    const wasIdle = this.#idle(id);
    const reads = this.rpc.context.sessionReads.for(target);
    let before: MessageCursor | undefined;
    let found = false, replied = false;
    do {
      const opts = { before };
      const page = await (reads.snapshotMessages?.(id, opts, signal) ??
        reads.listMessages(id, opts, signal));
      signal.throwIfAborted();
      for (const message of page.items) {
        if (message.id === messageID && message.role === "user") found = true;
        if (message.role === "assistant" && message.replyTo === messageID) {
          replied = true;
        }
      }
      before = page.older ?? undefined;
    } while (!found && before);
    if (!this.#sameObservation(row)) return;
    if (replied) {
      this.#apply(row, { type: "started", evidence: "native-reply" });
    } else if (found) {
      if (this.#apply(row, { type: "admitted", evidence: "native-history" })) {
        this.#pulse(id);
      }
    } else if (row.state.phase === "unknown" && wasIdle && this.#idle(id)) {
      this.#apply(row, { type: "lost", evidence: "not-in-history" });
    }
  }

  async #checkBranch(
    row: Row,
    target: SessionTarget,
    wait: <T>(result: Promise<T>) => Promise<T>,
    signal: AbortSignal,
    snapshot?: ContentSession,
  ): Promise<{ boundary: string | null } | undefined> {
    const reads = this.rpc.context.sessionReads.for(target);
    const session = snapshot && !snapshot.revert ? snapshot : await wait(
      reads.getSession(row.sessionID, signal, "send"),
    );
    const owner = row.branchScope
      ? parseJson(row.branchScope) as BranchScope
      : undefined;
    const verdict = await decidePromptBranch(
      session,
      row,
      async (revert) => {
        if (!owner || !this.preserveBranch) return false;
        try {
          return await this.preserveBranch(owner, row.sessionID, revert, {
            target,
            signal,
            wait,
          });
        } catch (cause) {
          signal.throwIfAborted();
          if (
            cause instanceof OperationFailure && cause.outcome === "unavailable"
          ) throw cause;
          this.diagnostic(cause);
          return false;
        }
      },
    );
    signal.throwIfAborted();
    const current = this.#store.get(row.sessionID, row.messageID);
    if (!sameBranchAdmission(row, current)) return;
    if (verdict.kind === "forward") {
      return { boundary: promptBranchBoundary(session) };
    }
    if (verdict.kind === "retired") {
      if (
        this.#apply(current!, {
          type: "refused",
          reason: "The staged conversation is no longer active.",
        })
      ) this.#pulse(row.sessionID);
      return;
    }
    if (current!.blockedBoundary !== verdict.boundary) {
      this.#apply(current!, { type: "hold", reason: "consent" }, undefined, {
        bind: verdict.boundary,
      });
    }
  }

  #pulse(id: string): void {
    if (this.#stopping.has(id)) return;
    if (!this.#lane || !this.#sessions.has(id) || this.#stop.signal.aborted) {
      return;
    }
    if (this.#runs.has(id)) {
      this.#runs.set(id, true);
      return;
    }
    this.#runs.set(id, false);
    queueMicrotask(() => {
      void this.#advance(id).catch((cause) => {
        if (!this.#stop.signal.aborted) this.diagnostic(cause);
      }).finally(() => {
        const dirty = this.#runs.get(id);
        this.#runs.delete(id);
        if (dirty) this.#pulse(id);
      });
    });
  }

  async #hydrateForGeneration(
    id: string,
    instance: string,
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<void> {
    const row = this.index.getMetadata(id);
    const generation = this.#generations.get(instance);
    const core = target.harness.core;
    if (
      !generation || !core.hydrate || this.#hydrated.get(id) === generation ||
      activityKnown(row)
    ) return;
    // An idle session outside the reconnect inventory can still have an old
    // activity snapshot. Request only the held session, once per generation.
    this.#hydrated.set(id, generation);
    await core.hydrate([id], signal, { priority: "interactive" });
  }

  /** Re-run the decision for every live record of one session. */
  async #advance(id: string): Promise<void> {
    if (this.#stopping.has(id)) return;
    const signal = this.#stop.signal;
    signal.throwIfAborted();
    const instance = this.index.projectInstance(id);
    let connected = this.rpc.harnessConnected(instance);
    let rows = this.#store.live(id);
    if (!rows.length) return;
    const resolveTarget = (): SessionTarget | undefined => {
      try {
        return this.rpc.context.sessionTarget(id);
      } catch {
        return undefined;
      }
    };
    let target = resolveTarget();
    let available = !!target && target.available !== false;
    this.#forgetBlockers(id, rows);
    let decisions = rows.map((_, position) =>
      this.#decide(id, rows, position, available)
    );
    let hydrateMs = 0;
    if (connected && target && available) {
      const exactCheck = !!target.harness.capabilities.prompt?.checkSubmission;
      const metadata = this.index.getMetadata(id);
      const needsHydrate = rows.some((row, position) =>
        decisionNeedsLiveHydrate(decisions[position], metadata) ||
        legacyObservationNeedsLiveHydrate(row.state, exactCheck, metadata)
      );
      if (needsHydrate) {
        const hydrateStart = performance.now();
        await this.#hydrateForGeneration(id, instance, target, signal);
        hydrateMs = performance.now() - hydrateStart;
        signal.throwIfAborted();
        if (this.#stopping.has(id)) return;
        connected = this.rpc.harnessConnected(instance);
        rows = this.#store.live(id);
        if (!rows.length) return;
        target = resolveTarget();
        available = !!target && target.available !== false;
        this.#forgetBlockers(id, rows);
        decisions = rows.map((_, position) =>
          this.#decide(id, rows, position, available)
        );
      }
      if (connected && target && available) {
        for (const row of rows) this.#observe(row, target);
      }
    }
    const delivery = this.#delivery(id);
    for (const [position, row] of rows.entries()) {
      const decision = decisions[position];
      if (
        row.automation && ledgerLocal(row.state) &&
        (decision.kind !== "hand" || !this.#validAutomation(row, true))
      ) {
        this.#expireAutomation(row);
        continue;
      }
      if (decision.kind === "hold") {
        this.#apply(row, { type: "hold", reason: decision.reason });
        const block = this.#blockers.get(blockKey(id, row.messageID));
        if (
          block && connected && target && target.available !== false &&
          decision.reason === block.reason
        ) {
          this.#scheduleBlockerRecheck(id, row.messageID, block);
        }
      } else if (decision.kind === "hand" && target) {
        // Waiting is not work: behind the session's operation in flight (a
        // compaction, a revert) hold with that reason; the next session fact
        // decides again.
        // One handoff starts at a time; its end advances the session again.
        // Meanwhile later records are still decided, so a prompt behind a
        // running shell names that reason instead of looking received.
        if (this.#handing.has(id)) continue;
        if (
          this.rpc.migrating.isMigrating(id) ||
          this.#lane?.sessionEffectPending(this.#principal, id)
        ) {
          if (row.automation) this.#expireAutomation(row);
          else this.#apply(row, { type: "hold", reason: "session-operation" });
          continue;
        }
        if (this.#stopping.has(id)) return;
        this.#handing.add(id);
        const controller = new AbortController();
        this.#handoffAbort.set(id, controller);
        this.#handoffMessage.set(id, row.messageID);
        const task = this.#handoff(
          row,
          decision.mode,
          target,
          delivery,
          hydrateMs,
          controller.signal,
        )
          .catch(
            (cause) => {
              const latest = row.automation &&
                this.#store.get(id, row.messageID);
              if (latest && ledgerLocal(latest.state)) {
                this.#expireAutomation(latest);
              }
              if (!this.#stop.signal.aborted) this.diagnostic(cause);
            },
          ).finally(() => {
            if (this.#handoffAbort.get(id) === controller) {
              this.#handoffAbort.delete(id);
              this.#handoffTasks.delete(id);
              this.#handoffReason.delete(id);
              this.#handoffMessage.delete(id);
            }
            this.#handing.delete(id);
            if (!this.hasPending(id)) {
              for (const listener of this.#settlementListeners) listener(id);
            }
            this.#pulse(id);
          });
        this.#handoffTasks.set(id, task.then(() => {}, () => {}));
        return;
      }
    }
  }

  async #handoff(
    row: Row,
    mode: "queue" | "steer" | "idle",
    _initialTarget: SessionTarget,
    _initialDelivery: PromptDeliveryCapability,
    hydrateMs = 0,
    handoffAbortSignal: AbortSignal = this.#stop.signal,
  ): Promise<void> {
    const signal = AbortSignal.any([this.#stop.signal, handoffAbortSignal]),
      id = row.sessionID;
    let attempted = false;
    let settled = false;
    let handed: Row | undefined;
    let resolvedDelivery = _initialDelivery;
    const cancelHandoff = (cause: unknown): void => {
      if (settled || this.#stop.signal.aborted) return;
      const latest = this.#store.get(id, row.messageID);
      if (!latest) return;
      if (attempted) {
        this.#apply(latest, failureFact(cause, true, resolvedDelivery));
      } else {
        if (handed) {
          this.#apply(latest, {
            type: "deferred",
            reason: "session-operation",
          });
        }
        const local = this.#store.get(id, row.messageID)!;
        if (local.automation) this.#expireAutomation(local, true);
        else if (
          this.#handoffReason.get(id) === "stop" || this.#stopping.has(id)
        ) {
          this.#apply(local, stopCancelledFact(local));
        }
      }
      settled = true;
    };
    const started = performance.now();
    const timings: HandoffTimings = {
      hydrateMs,
      effectWaitMs: 0,
      preflightMs: 0,
      selectionMs: 0,
      provenanceMs: 0,
      postMs: 0,
      totalMs: 0,
    };
    const decide = (target: SessionTarget) => {
      const rows = this.#store.live(id);
      const position = rows.findIndex((r) => r.messageID === row.messageID);
      if (position < 0) return { kind: "none" } as const;
      return this.#decide(id, rows, position, target.available !== false);
    };
    const holdForMigration = (): boolean => {
      if (!this.rpc.migrating.isMigrating(id)) return false;
      const latest = this.#store.get(id, row.messageID);
      if (latest) {
        if (latest.automation) this.#expireAutomation(latest);
        else this.#apply(latest, { type: "hold", reason: "session-operation" });
      }
      return true;
    };
    const resolveTarget = (): {
      target: SessionTarget;
      delivery: PromptDeliveryCapability;
      reads: ReturnType<RpcRegistry["context"]["sessionReads"]["for"]>;
    } | undefined => {
      try {
        const target = this.rpc.context.sessionTarget(id);
        return {
          target,
          delivery: this.#delivery(id),
          reads: this.rpc.context.sessionReads.for(target),
        };
      } catch {
        return undefined;
      }
    };
    try {
      await this.#lane!.sessionEffect(
        this.#principal,
        id,
        signal,
        async (wait) => {
          timings.effectWaitMs = performance.now() - started;
          if (holdForMigration()) return;
          let resolved = resolveTarget();
          if (
            !resolved || decide(resolved.target).kind !== "hand" ||
            row.automation && !this.#validAutomation(row, true)
          ) {
            if (row.automation) this.#expireAutomation(row);
            return;
          }
          const before = this.#store.get(id, row.messageID);
          if (!before || !sameBranchAdmission(row, before)) return;
          const peerPrompt = before.origin?.kind === "peer";
          const readPeerBranch = async (
            reads: ReturnType<RpcRegistry["context"]["sessionReads"]["for"]>,
            snapshot?: ContentSession,
          ): Promise<
            { boundary: null; refused?: undefined } | { refused: string }
          > => {
            const session = snapshot ??
              await reads.getSession(id, signal, "send");
            if (session.archived) {
              return { refused: "The target session is archived." };
            }
            if (session.revert !== undefined) {
              return {
                refused: "The target session has a staged conversation branch.",
              };
            }
            return { boundary: null };
          };
          const readAutomationBranch = async (
            reads: ReturnType<RpcRegistry["context"]["sessionReads"]["for"]>,
            snapshot?: ContentSession,
          ) => {
            const session = snapshot ??
              await reads.getSession(id, signal, "send");
            return session.revert !== undefined || session.archived ||
                session.parentID
              ? undefined
              : { boundary: null };
          };
          const deferredPreflight = !before.automation && !peerPrompt &&
            before.kind === "prompt" &&
            capability(resolved.target, "prompt").fencedPreflight === true;
          const peerCheck = peerPrompt
            ? await wait(readPeerBranch(resolved.reads))
            : undefined;
          if (peerPrompt) {
            signal.throwIfAborted();
            const latest = this.#store.get(id, row.messageID);
            if (!sameBranchAdmission(before, latest)) return;
            if (peerCheck?.refused) {
              this.#apply(latest!, {
                type: "refused",
                reason: peerCheck.refused,
              });
              return;
            }
          }
          let checked = peerPrompt
            ? { boundary: null }
            : before.automation
            ? await wait(readAutomationBranch(resolved.reads))
            : before.kind === "prompt" && !deferredPreflight
            ? await this.#checkBranch(before, resolved.target, wait, signal)
            : undefined;
          if (
            (before.automation ||
              (before.kind === "prompt" && !deferredPreflight)) &&
            !checked
          ) {
            if (before.automation) this.#expireAutomation(before);
            return;
          }
          if (holdForMigration()) return;
          resolved = resolveTarget();
          if (
            !resolved || decide(resolved.target).kind !== "hand" ||
            row.automation && !this.#validAutomation(row, true)
          ) {
            if (row.automation) this.#expireAutomation(row);
            return;
          }
          const { target, delivery, reads } = resolved;
          resolvedDelivery = delivery;
          const current = this.#store.get(id, row.messageID)!;
          if (!sameBranchAdmission(before, current)) return;
          const markHanded = () => {
            if (handed) return;
            const latest = this.#store.get(id, row.messageID);
            if (
              !sameBranchAdmission(before, latest) ||
              !this.#apply(latest!, { type: "handoff" })
            ) {
              throw new OperationFailure(
                "rejected",
                "prompt.branch-held",
                undefined,
              );
            }
            this.rpc.notifySessionActivity(
              "session.outbox.enqueue",
              id,
              row.messageID,
            );
            // Cleared by fresh evidence: a new deferral records a new blocker.
            const key = blockKey(id, row.messageID);
            this.#blockers.delete(key);
            this.#cancelRecheck(key);
            handed = this.#store.get(id, row.messageID)!;
          };
          if (!deferredPreflight) markHanded();
          function observePrompt(progress: { code?: string }): void {
            if (progress.code === "prompt-attempted") attempted = true;
          }
          const checkAutomation = () => {
            if (row.automation && !this.#validAutomation(row, false)) {
              throw new OperationFailure(
                "unavailable",
                "automation.expired",
                undefined,
                {
                  reason: "The settled occurrence expired before delivery.",
                },
              );
            }
          };
          const checkAtPost = async (
            snapshot?: ContentSession,
          ): Promise<void> => {
            signal.throwIfAborted();
            if (this.#stopping.has(id)) {
              throw new DOMException("Stopped before start", "AbortError");
            }
            if (snapshot && snapshot.id !== id) {
              throw new OperationFailure(
                "rejected",
                "revert.boundary-changed",
                undefined,
              );
            }
            const start = performance.now();
            try {
              if (row.automation) {
                checkAutomation();
                if (!await readAutomationBranch(reads, snapshot)) {
                  throw new OperationFailure(
                    "unavailable",
                    "automation.expired",
                    undefined,
                  );
                }
                // The async native read is itself a race window.
                checkAutomation();
                markHanded();
                return;
              }
              if (peerPrompt) {
                const peerCheck = await readPeerBranch(reads, snapshot);
                signal.throwIfAborted();
                if (peerCheck.refused) {
                  throw new OperationFailure(
                    "rejected",
                    "peer.branch-refused",
                    undefined,
                    { reason: peerCheck.refused },
                  );
                }
                markHanded();
                return;
              }
              if (!checked) {
                checked = await this.#checkBranch(
                  before,
                  target,
                  (read) => read,
                  signal,
                  snapshot,
                );
                if (!checked) {
                  throw new OperationFailure(
                    "rejected",
                    "prompt.branch-held",
                    undefined,
                  );
                }
                // Staged preservation can yield for history/consent work. Fence
                // again afterwards; the ordinary scalar needs no such second read.
                if (snapshot && !snapshot.revert) {
                  markHanded();
                  return;
                }
              }
              await assertPromptBranchCurrent(
                checked.boundary,
                () =>
                  snapshot && !snapshot.revert
                    ? Promise.resolve(snapshot)
                    : reads.getSession(id, signal, "send"),
                signal,
              );
              markHanded();
            } finally {
              timings.preflightMs += performance.now() - start;
            }
          };
          const activityBeforeHandoff = this.#activity.get(id) ?? 0;
          let fact: LedgerFact;
          let rejection: PublicFailure | undefined;
          try {
            const receipt = await wait(
              handOver(target, this.#unpack(handed ?? before), mode, {
                signal,
                key: {
                  key: row.messageID,
                  clientID: "outbox",
                  window: "outbox",
                  origin: row.origin?.kind === "peer" ? "api" : "composer",
                },
                progress: observePrompt,
                handoffTiming(stage, ms) {
                  timings[stage] += ms;
                },
                beforeEffect: () => {
                  signal.throwIfAborted();
                  if (this.#stopping.has(id)) {
                    throw new DOMException(
                      "Stopped before start",
                      "AbortError",
                    );
                  }
                  checkAutomation();
                  if (this.rpc.migrating.isMigrating(id)) {
                    throw new OperationFailure(
                      "unavailable",
                      "session.migrating",
                      undefined,
                      {
                        reason:
                          "Waiting for this session's current operation to finish.",
                      },
                    );
                  }
                  return row.automation ? checkAtPost() : Promise.resolve();
                },
                beforePrompt: checkAtPost,
                checkpoint: () => Promise.resolve(),
              }),
            );
            if (this.#stop.signal.aborted) return;
            if (!handed) markHanded();
            fact = receiptFact(row.messageID, receipt);
          } catch (cause) {
            if (this.#stop.signal.aborted) return;
            if (handoffAbortSignal.aborted) {
              cancelHandoff(cause);
              return;
            }
            if (
              cause instanceof OperationFailure &&
              cause.code === "prompt.branch-held"
            ) return;
            if (!handed) markHanded();
            fact = peerPrompt && cause instanceof OperationFailure &&
                cause.code === "peer.branch-refused"
              ? {
                type: "refused",
                reason: typeof cause.facts?.reason === "string"
                  ? cause.facts.reason
                  : "The peer target branch changed.",
              }
              : row.automation && cause instanceof OperationFailure &&
                  cause.code === "automation.expired"
              ? { type: "deferred", reason: "session-operation" }
              : failureFact(cause, attempted, delivery);
            if (fact.type === "refused" && cause instanceof OperationFailure) {
              rejection = retainedOutboxRejection(cause);
            }
          }
          const latest = this.#store.get(id, row.messageID);
          if (latest?.automation && fact.type === "deferred") {
            this.#expireAutomation(latest, true);
            this.#invalidAutomation.delete(blockKey(id, row.messageID));
            return;
          }
          const blocker = handoffBlocker(fact, activityBeforeHandoff);
          if (blocker) {
            this.#blockers.set(blockKey(id, row.messageID), blocker);
          }
          if (latest) this.#apply(latest, fact, rejection);
          settled = true;
          this.#invalidAutomation.delete(blockKey(id, row.messageID));
          if (fact.type === "lost" || fact.type === "deferred") this.#pulse(id);
        },
      );
    } catch (cause) {
      if (handoffAbortSignal.aborted && !this.#stop.signal.aborted) {
        cancelHandoff(cause);
      } else throw cause;
    } finally {
      timings.totalMs = hydrateMs + performance.now() - started;
      const diagnostic = formatSlowHandoffDiagnostic({
        sessionID: id,
        messageID: row.messageID,
        instance: this.index.projectInstance(id),
        generation: this.#generations.get(this.index.projectInstance(id)),
      }, timings);
      if (diagnostic) this.diagnostic(diagnostic);
    }
  }
}
