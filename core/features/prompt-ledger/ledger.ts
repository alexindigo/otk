// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  ascendingID,
  canonicalRequest,
  type ContentOp,
  type LedgerFact,
  ledgerFinal,
  ledgerInputParts,
  ledgerKind,
  ledgerLocal,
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
  type PromptBlocked,
  promptBranchBoundary,
  type PromptDeliveryCapability,
  type PromptEvidence,
  type PromptReceipt,
  type PublicFailure,
  requestFingerprint,
  type ServerFrame,
  sha256,
  type SubmissionReceipt,
  type ViewLease,
  type WaitReason,
} from "@otk/protocol";
import {
  type BranchScope,
  type DurableStore,
  type LedgerRow,
  PromptLedgerFiles,
  PromptLedgerReads,
  PromptLedgerStore,
  type StoreQueries,
  type StoreWrite,
  type WriterPublication,
} from "@otk/store";
import type { IndexStore } from "../../index/store.ts";
import { claimProvenSession } from "../../index/ownership.ts";
import type { RequestCoordinator } from "../../requests/coordinator.ts";
import {
  localExecution,
  localWrite,
  readExecution,
} from "../../requests/policies.ts";
import type { FrameSource } from "../../ws/connections.ts";
import { object, sessionID, text } from "../../ws/params.ts";
import type { RpcRegistry, SessionTarget } from "../../ws/registry.ts";
import { promptParts, selectionEdits } from "../prompt-parts.ts";
import { capability } from "../session-capability.ts";
import type { PreservePromptBranch } from "../saved-branches.ts";
import {
  assertPromptBranchCurrent,
  decidePromptBranch,
  promptBranchChanged,
  sameBranchAdmission,
} from "./branch.ts";
import {
  activityEvidence,
  decideDelivery,
  type HandoffBlock,
  nativeIdle,
} from "./scheduler.ts";
import { commandInput } from "../commands.ts";
import { shellInput } from "../shell.ts";
import {
  ledgerItem,
  ledgerRecallable,
  ledgerResendable,
  ledgerStatus,
  nativePromptAbsent,
  type ProjectionFacts,
  stoppedBeforeStart,
} from "./projection.ts";
import { enqueued, recalled, retried } from "./receipts.ts";
import {
  promptAdmission,
  type PromptChange,
  type PromptFact,
  promptIdentityConflict,
  recalledAlready,
  samePromptGeneration,
} from "./writes.ts";
import type { ApplicationWrite } from "../../storage/durable-commands.ts";

type Row = LedgerRow<LedgerState>;
type LedgerChanges = Pick<OutboxFrame, "settled" | "rejection">;
type PromptLedgerDurable =
  & Pick<
    DurableStore<
      ApplicationWrite,
      { promptLedger: PromptLedgerReads<LedgerState> }
    >,
    "read" | "execute"
  >
  & { statePath: string };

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
  return JSON.parse(JSON.stringify(value)) as T;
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
  if (message.role !== "user" || message.origin) return;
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

/** Native content that can clear an inbox ahead of a held record: an item
 * left the inbox, or one was promoted into history. */
export function inboxCleared(event: ContentOp): boolean {
  return event.op === "message.remove" ||
    event.op === "message.upsert" && event.message.role === "user" &&
      !event.message.inbox;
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

/** The Prompt Ledger: the one owner of every prompt after Send. The store
 * holds custody; the scheduler decides; adapters only report facts. The sets
 * below track work in flight, never the prompt or its state. */
export class PromptLedger implements FrameSource {
  static readProjection(queries: StoreQueries, statePath: string) {
    return new PromptLedgerReads<LedgerState>(queries, statePath);
  }

  readonly #store: PromptLedgerReads<LedgerState>;
  readonly #legacy?: PromptLedgerStore<LedgerState>;
  readonly #files?: PromptLedgerFiles;
  readonly #stop = new AbortController();
  readonly #sessions = new Set<string>();
  readonly #listeners = new Set<
    (sessionID: string, changes?: LedgerChanges) => void
  >();
  readonly #runs = new Map<string, boolean>();
  /** Sessions with a handoff started and not yet answered. */
  readonly #handing = new Set<string>();
  readonly #observing = new Map<string, boolean>();
  readonly #generations = new Map<string, string>();
  readonly #hydrated = new Map<string, string>();
  /** Native blockers of held records, apart from their displayed reason. */
  readonly #blockers = new Map<string, HandoffBlock>();
  /** Per session: how often its native activity evidence changed. */
  readonly #activity = new Map<string, number>();
  /** Prompts shown as Started until their session's run settles. */
  readonly #started = new Map<string, Set<string>>();
  readonly #unlisten: (() => void)[] = [];
  #lane?: RequestCoordinator;
  #principal = "local";
  #writeSuspended = false;

  static async openDurable(
    rpc: RpcRegistry,
    index: IndexStore,
    durable: PromptLedgerDurable,
    diagnostic: (cause: unknown) => void,
    preserveBranch?: PreservePromptBranch,
  ): Promise<PromptLedger> {
    await durable.execute({ name: "promptLedger.recover", input: undefined });
    return new PromptLedger(rpc, index, diagnostic, preserveBranch, durable);
  }

  constructor(
    readonly rpc: RpcRegistry,
    readonly index: IndexStore,
    readonly diagnostic: (cause: unknown) => void = console.error,
    readonly preserveBranch?: PreservePromptBranch,
    private readonly durable?: PromptLedgerDurable,
  ) {
    if (durable) {
      this.#store = durable.read.promptLedger;
      this.#files = new PromptLedgerFiles(durable.statePath);
    } else {
      this.#store = this.#legacy = new PromptLedgerStore<LedgerState>(
        rpc.context.directStore(),
      );
      this.#legacy.recoverInterrupted();
    }
    for (const id of this.#store.sessions()) this.#sessions.add(id);
    // Level-triggered: every session fact re-runs the decision.
    this.#unlisten.push(index.observe((entry, previous, delta) => {
      if (activityEvidence(entry) !== activityEvidence(previous)) {
        this.#activityChanged(entry.id);
      }
      if (delta || entry === previous) return;
      if (this.#sessions.has(entry.id)) this.#pulse(entry.id);
      if (this.#started.has(entry.id) && nativeIdle(entry)) {
        this.#started.delete(entry.id);
        this.#publish(entry.id);
      }
    }));
    this.register();
  }

  #activityChanged(id: string): void {
    this.#activity.set(id, (this.#activity.get(id) ?? 0) + 1);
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
    return decideDelivery(
      blocker ? { ...row, blocker } : row,
      rows.slice(0, position),
      this.#delivery(id),
      {
        connected: this.rpc.harnessConnected(this.index.projectInstance(id)),
        available,
        metadata: this.index.getMetadata(id),
        activityRevision: this.#activity.get(id) ?? 0,
      },
    );
  }

  /** Forget blockers of records no longer held here. */
  #forgetBlockers(id: string, rows: readonly Row[]): void {
    const held = new Set(
      rows.filter(({ state }) => ledgerLocal(state)).map(({ messageID }) =>
        blockKey(id, messageID)
      ),
    );
    for (const key of this.#blockers.keys()) {
      if (key.startsWith(`${id}\n`) && !held.has(key)) {
        this.#blockers.delete(key);
      }
    }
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
    for (const id of this.#sessions) this.#pulse(id);
  }
  storageRecovered(): void {
    this.#writeSuspended = false;
    for (const id of this.#sessions) this.#pulse(id);
  }
  close(): void {
    this.#stop.abort();
    for (const stop of this.#unlisten) stop();
    this.#listeners.clear();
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
    if (found && row) {
      const writing = this.#apply(row, found.fact, undefined, undefined, true);
      if (typeof writing !== "boolean") void writing.catch(this.diagnostic);
    }
    const inboxChanged = event.op === "message.remove" ||
      event.op === "message.upsert" && event.message.role === "user";
    // Only a native inbox can hold work ahead of a selection change.
    if (delivery.queue === "native" && inboxCleared(event)) {
      this.#activityChanged(sessionID);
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
    return ledgerItem(
      row,
      row.payloadRef ? ledgerInputParts(this.#unpack(row)) : [],
      facts,
      this.#store.successor(row.sessionID, row.messageID),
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
    const rpc = this.rpc;
    rpc.register("session.outbox.enqueue", {
      legacyCapability: "prompt",
      execution: {
        ...localExecution(scope, enqueued),
        durable: "session.outbox.enqueue",
      },
      params: ledgerInput,
      handler: async (ctx, input) => {
        const target = ctx.sessionTarget(input.sessionID);
        const kind = ledgerKind(input);
        capability(
          target,
          kind === "command"
            ? "commands"
            : kind === "shell"
            ? "shell"
            : "prompt",
        );
        // Session IDs are globally owner-qualified. On a cold singleton, prove
        // the ID rather than letting the ledger establish the native owner.
        if (
          target.sessionAdmission &&
          !target.sessionAdmission.owns(input.sessionID)
        ) {
          const reading = ctx.sessionReads.for(target).identities(
            [input.sessionID],
            ctx.execution?.signal,
          );
          const rows = await (ctx.execution?.wait?.(reading) ?? reading);
          const witness = rows.find((row) => row.id === input.sessionID);
          const claim = witness &&
            claimProvenSession(
              target.sessionAdmission,
              witness.id,
              witness.parentID,
            );
          if (
            !(typeof claim === "object"
              ? await (ctx.execution?.wait?.(claim) ?? claim)
              : claim)
          ) {
            throw new HarnessError("session", "That session is not available.");
          }
        }
        const { afterRecall, ...rest } = input;
        const { branchScope, branchConsent, ...body } = rest as OutboxPrompt;
        const payload = canonicalRequest(body);
        const fingerprint = await requestFingerprint(canonicalRequest(input));
        const owner = branchScope && {
          ...branchScope,
          principal: ctx.execution?.principal ?? this.#principal,
          profile: await sha256(branchScope.profile),
        };
        const admission = {
          ...scope(input),
          messageID: input.messageID,
          intent:
            kind === "prompt" && (input as OutboxPrompt).delivery === "steer"
              ? "steer" as const
              : "queue" as const,
          kind,
          createdAt: Date.now(),
          payload,
          fingerprint,
          branchScope: owner,
          consentBoundary: branchConsent,
          afterRecall,
        };
        if (this.durable) {
          try {
            return (await ctx.execution!.localCommand!({
              name: "session.outbox.enqueue",
              input: admission,
            })).value;
          } catch (cause) {
            if (
              cause instanceof Error && cause.name === "WriterRejected" &&
              cause.message === promptIdentityConflict
            ) {
              throw new HarnessError(
                "request.conflict",
                promptIdentityConflict,
              );
            }
            throw cause;
          }
        }
        return localWrite(ctx, (tx) => {
          const state = this.#legacy!.admit(admission, tx);
          if (!state) {
            throw new HarnessError(
              "request.conflict",
              promptIdentityConflict,
            );
          }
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
      execution: {
        ...localExecution(scope, retried),
        durable: "session.outbox.consent",
      },
      handler: (ctx, target) =>
        this.durable
          ? ctx.execution!.localCommand!({
            name: "session.outbox.consent",
            input: target,
          }).then(({ value }) => value)
          : localWrite(ctx, (tx) => {
            const row = this.#store.get(target.sessionID, target.messageID);
            const queued = !!row &&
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
        return row && this.#recallable(row) ? this.#unpack(row) : null;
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
          .filter(({ state }) =>
            state.phase === "settled" && state.reason === stoppedBeforeStart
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
      execution: {
        ...localExecution(scope, recalled),
        durable: "session.outbox.recall",
      },
      handler: async (ctx, target) => {
        const rows = () =>
          target.messages.flatMap((messageID) => {
            const row = this.#store.get(target.sessionID, messageID);
            return row ? [row] : [];
          });
        let current = rows();
        if (this.durable) {
          const pending =
            current.length === 1 && target.messages.length === 1 &&
              current[0].state.phase === "accepted" &&
              this.#recallable(current[0])
              ? current[0]
              : undefined;
          const read = pending && this.#nativeWithdrawal(pending);
          const fact = read
            ? await (ctx.execution?.wait?.(read) ?? read)
            : undefined;
          return (await ctx.execution!.localCommand!({
            name: "session.outbox.recall",
            input: {
              sessionID: target.sessionID,
              messages: target.messages,
              idle: this.#idle(target.sessionID),
              ...(pending && fact &&
                {
                  native: {
                    expected: promptAdmission(pending),
                    fact,
                    generationOnly: true,
                  },
                }),
            },
          })).value;
        }
        if (current.length !== target.messages.length) {
          return { recalled: false };
        }
        // A replayed Recall finds its own completed withdrawal.
        if (current.every(recalledAlready)) return { recalled: true };
        const pending = current.filter((row) =>
          row.state.phase === "accepted" && this.#recallable(row)
        );
        if (pending.length && current.length === 1) {
          const wait = <T>(work: Promise<T>) =>
            ctx.execution?.wait?.(work) ?? work;
          await wait(this.#withdrawNative(pending[0]));
          return localWrite(
            ctx,
            () => ({ recalled: rows().every(recalledAlready) }),
            recalled,
          );
        }
        return localWrite(ctx, (tx) => {
          current = rows();
          if (
            current.some((row) =>
              !this.#recallable(row) || row.state.phase === "accepted"
            )
          ) return { recalled: false };
          for (const row of current) {
            this.#write(row, { type: "withdrawn", by: "recall" }, tx);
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
      execution: {
        ...localExecution(scope, retried),
        durable: "session.outbox.retry",
      },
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
        const admission = {
          sessionID: target.sessionID,
          messageID,
          intent: row.intent,
          kind: row.kind,
          createdAt: Date.now(),
          payload,
          fingerprint,
          linkedTo: row.messageID,
        };
        if (this.durable) {
          return (await ctx.execution!.localCommand!({
            name: "session.outbox.retry",
            input: {
              expected: promptAdmission(row),
              input: admission,
              facts: {
                idle: this.#idle(target.sessionID),
                checkable: this.#supportsExactCheck(target.sessionID),
              },
            },
          })).value;
        }
        return localWrite(ctx, (tx) => {
          const current = this.#store.get(target.sessionID, target.messageID);
          if (!current || !this.#resendable(current)) return { queued: false };
          this.#legacy!.admit(admission, tx);
          this.#after(tx, target.sessionID);
          return { queued: true, messageID };
        }, retried);
      },
    });
    if (this.#legacy?.db.availability.status().degraded) {
      this.storageRecovered();
    }
  }

  /** Retire dispatch eligibility before the native abort can publish idle,
   * and cancel native pending prompts by exact ID (promotion may win). The
   * input stays for the normal durable Recall handoff. Runs inside the
   * session's own native effect, so it does not take the ledger lane. */
  async stopPending(id: string): Promise<void> {
    const stop = { type: "stopped", reason: stoppedBeforeStart } as const;
    if (this.durable) {
      await this.durable.execute({
        name: "promptLedger.stop",
        input: { sessionID: id },
      });
    } else {this.#legacy!.db.write((tx) => {
        for (const row of this.#store.live(id)) {
          if (ledgerLocal(row.state)) this.#write(row, stop, tx);
        }
        this.#after(tx, id);
      });}
    for (const row of this.#store.live(id)) {
      if (row.state.phase === "accepted" && this.#recallable(row)) {
        await this.#withdrawNative(row, stop, false);
      }
    }
  }

  #unpack(row: Row): OutboxInput {
    return JSON.parse(this.#store.readPayload(row)) as OutboxInput;
  }
  /** An explicit Send again is offered only where delivery stays unknown
   * without an exact native check, and only once. */
  #resendable(row: Row): boolean {
    return ledgerResendable(
      row.state,
      this.#facts(row.sessionID),
      this.#store.successor(row.sessionID, row.messageID),
    );
  }
  #recallable(row: Row): boolean {
    return ledgerRecallable(row.state, this.#facts(row.sessionID));
  }

  /** Cancel an exact native pending input in the session's own lane, after
   * any handoff in flight. Promotion may win the race: then it started. */
  async #withdrawNative(
    row: Row,
    cancelled: LedgerFact = { type: "withdrawn", by: "native-cancel" },
    lane = true,
  ): Promise<void> {
    const fact = await this.#nativeWithdrawal(row, cancelled, lane);
    if (!fact) return;
    const latest = this.#store.get(row.sessionID, row.messageID);
    if (
      latest &&
      (!this.durable || samePromptGeneration(promptAdmission(row), latest))
    ) {
      await this.#apply(latest, fact, undefined, undefined, true);
    }
  }

  async #nativeWithdrawal(
    row: Row,
    cancelled: LedgerFact = { type: "withdrawn", by: "native-cancel" },
    lane = true,
  ): Promise<LedgerFact | undefined> {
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
    if (receipt.state === "withdrawn" || receipt.state === "absent") {
      // Absent after a definite native admission is the same cancellation:
      // the input is neither pending nor in history.
      return cancelled;
    } else if (receipt.state === "started") {
      return { type: "started", evidence: "native-promotion" };
    }
  }
  #idle(id: string): boolean {
    return this.rpc.harnessConnected(this.index.projectInstance(id)) &&
      nativeIdle(this.index.getMetadata(id));
  }
  #after(tx: StoreWrite, id: string, settled?: OutboxFrame["settled"]): void {
    this.#legacy!.db.afterCommit(tx, () => {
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
    return this.#legacy!.apply(row, next, {
      release: ledgerFinal(next),
      ...boundary,
    }, tx);
  }

  /** Apply one fact and publish what changed. */
  #apply(
    row: Row,
    fact: LedgerFact,
    rejection?: PublicFailure,
    boundary?: { bind: string },
    generationOnly?: boolean,
  ): boolean | Promise<boolean> {
    const next = ledgerTransition(row.state, fact);
    if (this.durable) {
      if (this.#writeSuspended) return false;
      if (!generationOnly && same(next, row.state) && !boundary?.bind) {
        return false;
      }
      const input: PromptFact = {
        expected: promptAdmission(row),
        fact,
        bind: boundary?.bind,
        generationOnly,
        rejection,
      };
      return this.durable.execute({ name: "promptLedger.fact", input }).then(
        ({ value }) => !!value,
        (cause: unknown) => {
          // A missing ack fences this writer generation. Do not spin the
          // level-triggered scheduler against the pinned older view.
          if (cause instanceof Error && cause.name === "WriterUnavailable") {
            this.#writeSuspended = true;
          }
          throw cause;
        },
      );
    }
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
        next.phase === "settled" && next.result === "ok"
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

  /** Called by DurableStore.apply on the read-visibility edge, even if the
   * originating request was cancelled after dispatch. */
  applyAcknowledged(publication: WriterPublication<ApplicationWrite>): void {
    let change: PromptChange | undefined;
    switch (publication.name) {
      case "session.outbox.enqueue":
      case "session.outbox.consent":
      case "session.outbox.recall":
      case "session.outbox.retry":
        change = publication.value.change;
        break;
      case "promptLedger.fact":
      case "promptLedger.stop":
        change = publication.value;
        break;
      default:
        return;
    }
    if (!change) return;
    const { sessionID, released, states = [], rejection, pulse } = change;
    for (const ref of released ?? []) {
      void this.#files!.removeAcknowledged(ref).catch(this.diagnostic);
    }
    if (this.#stop.signal.aborted) return;
    for (const { messageID, state } of states) {
      if (state.phase !== "started") continue;
      const shown = this.#started.get(sessionID) ?? new Set<string>();
      shown.add(messageID);
      this.#started.set(sessionID, shown);
    }
    const settled = states.filter(({ state }) =>
      state.phase === "withdrawn" ||
      state.phase === "settled" && state.result === "ok"
    );
    this.#publish(
      sessionID,
      settled.length ? { settled } : rejection ? { rejection } : undefined,
    );
    if (pulse) this.#pulse(sessionID);
  }

  #sameObservation(row: Row): boolean {
    const current = this.#store.get(row.sessionID, row.messageID);
    return !!current && same(current.state, row.state) &&
      current.fingerprint === row.fingerprint &&
      current.createdAt === row.createdAt;
  }

  async #checkSubmission(
    id: OutboxID,
    signal: AbortSignal,
    wait: (read: Promise<PromptEvidence>) => Promise<PromptEvidence>,
  ): Promise<PromptEvidence> {
    const row = this.#store.get(id.sessionID, id.messageID);
    if (
      row?.state.phase === "settled" && row.state.reason === nativePromptAbsent
    ) {
      return { state: "absent" };
    }
    // A ledger record (including a tombstone) takes precedence over a
    // browser checkpoint's direct native observation.
    if (row ? row.state.phase !== "unknown" : false) {
      return { state: "unavailable" };
    }
    const current = AbortSignal.any([signal, this.#stop.signal]);
    const evidence = await wait(this.#exactEvidence(id, current));
    current.throwIfAborted();
    if (row) {
      if (!this.#sameObservation(row)) return { state: "unavailable" };
      await this.#observed(row, evidence);
    } else if (this.#store.get(id.sessionID, id.messageID)) {
      return { state: "unavailable" };
    }
    return evidence;
  }

  /** Exact native evidence for one record. Unsupported or unavailable reads
   * never count as absence. */
  #observed(
    row: Row,
    evidence: PromptEvidence,
  ): boolean | Promise<boolean> | undefined {
    if (evidence.state === "absent") {
      return this.#apply(row, { type: "refused", reason: nativePromptAbsent });
    } else if (evidence.state === "present") {
      const { receipt } = evidence;
      return this.#apply(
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
      if (next?.payloadRef) this.#observe(next, target);
    });
  }

  async #observeExact(row: Row, target: SessionTarget) {
    const signal = this.#stop.signal;
    const evidence = await this.#exactEvidence(row, signal, target);
    signal.throwIfAborted();
    if (!this.#sameObservation(row)) return;
    // Absence at one observation is not proof: an in-flight POST can still
    // land, and an admitted item can be racing promotion. Only an explicit
    // Check send concludes it.
    if (evidence.state === "absent") return;
    await this.#observed(row, evidence);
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
      await this.#apply(row, { type: "started", evidence: "native-reply" });
    } else if (found) {
      if (
        await this.#apply(row, { type: "admitted", evidence: "native-history" })
      ) {
        this.#pulse(id);
      }
    } else if (row.state.phase === "unknown" && wasIdle && this.#idle(id)) {
      await this.#apply(row, { type: "lost", evidence: "not-in-history" });
    }
  }

  async #checkBranch(
    row: Row,
    target: SessionTarget,
    wait: <T>(result: Promise<T>) => Promise<T>,
    signal: AbortSignal,
  ): Promise<{ boundary: string | null } | undefined> {
    const reads = this.rpc.context.sessionReads.for(target);
    const session = await wait(
      reads.getSession(row.sessionID, signal, "send"),
    );
    const owner = row.branchScope
      ? JSON.parse(row.branchScope) as BranchScope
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
        await this.#apply(current!, {
          type: "refused",
          reason: "The staged conversation is no longer active.",
        })
      ) this.#pulse(row.sessionID);
      return;
    }
    if (current!.blockedBoundary !== verdict.boundary) {
      await this.#apply(
        current!,
        { type: "hold", reason: "consent" },
        undefined,
        {
          bind: verdict.boundary,
        },
      );
    }
  }

  #pulse(id: string): void {
    if (
      !this.#lane || this.#writeSuspended || !this.#sessions.has(id) ||
      this.#stop.signal.aborted
    ) {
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
      row && row.activityAuthority !== "stale" &&
        row.activityAuthority !== "unknown"
    ) return;
    // An idle session outside the reconnect inventory can still have an old
    // activity snapshot. Request only the held session, once per generation.
    this.#hydrated.set(id, generation);
    await core.hydrate([id], signal);
  }

  /** Re-run the decision for every live record of one session. */
  async #advance(id: string): Promise<void> {
    const signal = this.#stop.signal;
    signal.throwIfAborted();
    const instance = this.index.projectInstance(id);
    const connected = this.rpc.harnessConnected(instance);
    if (!this.#store.live(id).length) return;
    let target: SessionTarget | undefined;
    try {
      target = this.rpc.context.sessionTarget(id);
    } catch {
      target = undefined;
    }
    if (connected && target && target.available !== false) {
      await this.#hydrateForGeneration(id, instance, target, signal);
      signal.throwIfAborted();
      for (const row of this.#store.live(id)) this.#observe(row, target);
    }
    const delivery = this.#delivery(id);
    const rows = this.#store.live(id);
    this.#forgetBlockers(id, rows);
    for (const [position, row] of rows.entries()) {
      const decision = this.#decide(
        id,
        rows,
        position,
        !!target && target.available !== false,
      );
      if (decision.kind === "hold") {
        const writing = this.#apply(row, {
          type: "hold",
          reason: decision.reason,
        });
        if (typeof writing !== "boolean") await writing;
      } else if (decision.kind === "hand" && target) {
        // Waiting is not work: behind the session's operation in flight (a
        // compaction, a revert) hold with that reason; the next session fact
        // decides again.
        // One handoff starts at a time; its end advances the session again.
        // Meanwhile later records are still decided, so a prompt behind a
        // running shell names that reason instead of looking received.
        if (this.#handing.has(id)) continue;
        if (this.#lane?.sessionEffectPending(this.#principal, id)) {
          const writing = this.#apply(row, {
            type: "hold",
            reason: "session-operation",
          });
          if (typeof writing !== "boolean") await writing;
          continue;
        }
        this.#handing.add(id);
        void this.#handoff(row, decision.mode, target, delivery).catch(
          (cause) => {
            if (!this.#stop.signal.aborted) this.diagnostic(cause);
          },
        ).finally(() => {
          this.#handing.delete(id);
          this.#pulse(id);
        });
        return;
      }
    }
  }

  async #handoff(
    row: Row,
    mode: "queue" | "steer" | "idle",
    target: SessionTarget,
    delivery: PromptDeliveryCapability,
  ): Promise<void> {
    const signal = this.#stop.signal, id = row.sessionID;
    const instance = this.index.projectInstance(id);
    const generation = this.#generations.get(instance);
    const sameTarget = () =>
      this.index.projectInstance(id) === instance &&
      this.#generations.get(instance) === generation &&
      target.sessionAdmission?.active() !== false;
    const reads = this.rpc.context.sessionReads.for(target);
    const decide = (replace?: Row) => {
      const rows = this.#store.live(id);
      const position = rows.findIndex((r) => r.messageID === row.messageID);
      if (position < 0) return { kind: "none" } as const;
      if (replace) rows[position] = replace;
      return this.#decide(id, rows, position, target.available !== false);
    };
    await this.#lane!.sessionEffect(
      this.#principal,
      id,
      signal,
      async (wait) => {
        if (decide().kind !== "hand" || this.durable && !sameTarget()) return;
        const before = this.#store.get(id, row.messageID);
        if (!before || !sameBranchAdmission(row, before)) return;
        // Only a prompt continues a staged conversation; commands and shell
        // never had a branch hold (addendum 1 keeps their behavior).
        const checked = before.kind === "prompt"
          ? await this.#checkBranch(before, target, wait, signal)
          : { boundary: null };
        if (
          !checked || decide().kind !== "hand" || this.durable && !sameTarget()
        ) return;
        const current = this.#store.get(id, row.messageID)!;
        if (!sameBranchAdmission(before, current)) return;
        const writing = this.#apply(current, { type: "handoff" });
        if (!(typeof writing === "boolean" ? writing : await wait(writing))) {
          return;
        }
        signal.throwIfAborted();
        const handed = this.#store.get(id, row.messageID);
        if (this.durable) {
          if (
            !samePromptGeneration(promptAdmission(current), handed) ||
            handed.state.phase !== "handed" ||
            handed.state.evidence !== "in-flight"
          ) return;
          const decision = decide(current);
          if (
            !sameTarget() || decision.kind !== "hand" || decision.mode !== mode
          ) {
            // Known no native attempt: requeue only after acknowledged deferral.
            await wait(
              Promise.resolve(
                this.#apply(handed, {
                  type: "deferred",
                  reason: !sameTarget()
                    ? "disconnected"
                    : decision.kind === "hold"
                    ? decision.reason
                    : "session-operation",
                }),
              ),
            );
            return;
          }
        }
        // Cleared by fresh evidence: a new deferral records a new blocker.
        this.#blockers.delete(blockKey(id, row.messageID));
        let attempted = false;
        function observePrompt(progress: { code?: string }): void {
          if (progress.code === "prompt-attempted") attempted = true;
        }
        async function checkAtPost(): Promise<void> {
          await assertPromptBranchCurrent(
            checked!.boundary,
            () => reads.getSession(id, signal, "send"),
            signal,
          );
        }
        let fact: LedgerFact;
        let rejection: PublicFailure | undefined;
        try {
          const receipt = await wait(
            handOver(target, this.#unpack(handed!), mode, {
              signal,
              key: {
                key: row.messageID,
                clientID: "outbox",
                window: "outbox",
                origin: "composer",
              },
              progress: observePrompt,
              beforeEffect: () => Promise.resolve(signal.throwIfAborted()),
              beforePrompt: checkAtPost,
              checkpoint: () => Promise.resolve(),
            }),
          );
          signal.throwIfAborted();
          fact = receiptFact(row.messageID, receipt);
        } catch (cause) {
          if (signal.aborted) return;
          fact = failureFact(cause, attempted, delivery);
          if (fact.type === "refused" && cause instanceof OperationFailure) {
            rejection = retainedOutboxRejection(cause);
          }
        }
        const latest = this.#store.get(id, row.messageID);
        if (
          this.durable &&
          !samePromptGeneration(promptAdmission(current), latest)
        ) return;
        if (remembersBlocker(fact)) {
          this.#blockers.set(blockKey(id, row.messageID), {
            reason: fact.reason,
            since: this.#activity.get(id) ?? 0,
          });
        }
        if (latest) {
          const writing = this.#apply(latest, fact, rejection, undefined, true);
          if (typeof writing !== "boolean") await wait(writing);
        }
        if (fact.type === "lost" || fact.type === "deferred") this.#pulse(id);
      },
    );
  }
}
