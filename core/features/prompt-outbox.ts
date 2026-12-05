// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  canonicalRequest,
  type IndexMetadata,
  type MessageCursor,
  OperationFailure,
  type OutboxFrame,
  type OutboxID,
  type OutboxItem,
  type OutboxPrompt,
  type OutboxStatus,
  promptBranchBoundary,
  type PromptEvidence,
  type PromptOutboxState,
  type PublicFailure,
  requestFingerprint,
  type ServerFrame,
  sha256,
  type ViewLease,
} from "@otk/protocol";
import {
  type BranchScope,
  type OutboxRecord,
  PromptOutbox,
  type StoreWrite,
} from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import type { RequestCoordinator } from "../requests/coordinator.ts";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
import type { FrameSource } from "../ws/connections.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcRegistry, SessionTarget } from "../ws/registry.ts";
import { promptParts } from "./prompt-parts.ts";
import { capability } from "./session-capability.ts";
import {
  assertPromptBranchCurrent,
  decidePromptBranch,
  promptBranchChanged,
  sameBranchAdmission,
} from "./prompt-outbox-branch.ts";
import type { PreservePromptBranch } from "./saved-branches.ts";

const stoppedBeforeStart = "Stopped before it started.";
const nativePromptAbsent = "The prompt was not found in the native session.";
type OutboxChanges = Pick<OutboxFrame, "settled" | "rejection">;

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

const states = new Set<unknown>([
  "queued",
  "forwarding",
  "uncertain",
  "rejected",
  "needs-consent",
  "forwarded",
  "recalled",
]);
const enqueued = metadataReceipt("prompt-outbox-enqueued", (value) => {
  const row = object(value);
  if (!states.has(row.state)) throw new TypeError("Invalid outbox receipt");
  return {
    messageID: text(row, "messageID")!,
    state: row.state as PromptOutboxState,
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
  return { queued: row.queued };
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
  const afterRecall = text(p, "afterRecall", true);
  if (afterRecall !== undefined && !/^[a-f0-9]{64}$/.test(afterRecall)) {
    throw new HarnessError("params", "Invalid recalled prompt version");
  }
  return {
    ...identity(p),
    mode: "normal",
    parts: promptParts(p.parts),
    delivery: p.delivery === "steer" ? "steer" : "queue",
    ...(agent === undefined ? {} : { agent }),
    ...(variant === undefined ? {} : { variant }),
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
function idle(row: IndexMetadata | undefined): boolean {
  return !!row && !row.deleted && row.activityAuthority !== "stale" &&
    row.activityAuthority !== "unknown" && row.status === "idle" &&
    !row.attention.permissions && !row.attention.questions &&
    !row.activity?.completion?.pending.length &&
    !row.activity?.completion?.continuation?.length;
}

/** The store owns custody; these sets track work/demand, never the prompt body. */
export class PromptDeliveryOutbox implements FrameSource {
  readonly #store: PromptOutbox;
  readonly #stop = new AbortController();
  readonly #sessions = new Set<string>();
  readonly #listeners = new Set<
    (sessionID: string, changes?: OutboxChanges) => void
  >();
  readonly #runs = new Map<string, boolean>();
  readonly #observing = new Map<string, boolean>();
  readonly #absent = new Set<string>();
  readonly #generations = new Map<string, string>();
  readonly #hydrated = new Map<string, string>();
  readonly #unlisten: (() => void)[] = [];
  #lane?: RequestCoordinator;
  #principal = "local";

  constructor(
    readonly rpc: RpcRegistry,
    readonly index: IndexStore,
    readonly diagnostic: (cause: unknown) => void = console.error,
    readonly preserveBranch?: PreservePromptBranch,
  ) {
    this.#store = new PromptOutbox(rpc.context.store);
    this.#store.recoverInterrupted();
    for (const id of this.#store.sessions()) this.#sessions.add(id);
    this.#unlisten.push(index.observe((entry, previous, delta) => {
      if (!delta && this.#sessions.has(entry.id) && entry !== previous) {
        this.#pulse(entry.id);
      }
    }));
    this.register();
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
  open(view: () => ViewLease): FrameSource {
    return {
      snapshot: () => this.frame(view().selected ?? null),
      listen: (listener) => {
        const snapshot = (id: string) => this.frame(id);
        function send(id: string, changes?: OutboxChanges) {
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
    const ready = id ? this.#idle(id) : false;
    const checkable = id ? this.#supportsExactCheck(id) : false;
    return {
      t: "session.outbox",
      sessionID: id,
      items: (id && this.#sessions.has(id) ? this.#store.active(id) : []).map(
        (row) => this.#projectItem(row, ready, checkable),
      ),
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

  #projectItem(
    row: OutboxRecord,
    ready: boolean,
    checkable: boolean,
  ): OutboxItem {
    return {
      messageID: row.messageID,
      createdAt: row.createdAt,
      intent: row.intent,
      state: row.state,
      parts: this.#unpack(row).parts.map((part) =>
        part.kind === "file" && part.source === "upload"
          ? {
            kind: "file",
            source: "queued-upload",
            name: part.name,
            mime: part.mime,
          }
          : part
      ),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.state === "rejected" && row.reason === nativePromptAbsent
        ? { recoverDraft: true }
        : {}),
      ...(row.state === "uncertain" && checkable ? { checkable: true } : {}),
      ...(row.blockedBoundary ? { consentBoundary: row.blockedBoundary } : {}),
      ...(row.state === "uncertain" && ready && this.#absent.has(row.messageID)
        ? { notConfirmed: true }
        : {}),
    };
  }

  #status(target: OutboxID): OutboxStatus | null {
    const status = this.#store.status(target.sessionID, target.messageID);
    if (
      !status || status.state === "recalled" || status.state === "forwarded"
    ) {
      return status;
    }
    const row = this.#entry(target);
    return row
      ? {
        ...status,
        item: this.#projectItem(
          row,
          this.#idle(target.sessionID),
          this.#supportsExactCheck(target.sessionID),
        ),
      }
      : status;
  }

  /** Load reconciliation observes existing custody without changing an outbox row. */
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
      params: prompt,
      handler: async (ctx, input) => {
        const target = ctx.sessionTarget(input.sessionID);
        capability(target, "prompt");
        // Session IDs are globally owner-qualified. On a cold singleton, prove
        // the ID rather than letting the queue establish the native owner.
        if (
          target.sessionAdmission &&
          !target.sessionAdmission.owns(input.sessionID)
        ) {
          const reading = target.harness.core.identities(
            [input.sessionID],
            ctx.execution?.signal,
          );
          const rows = await (ctx.execution?.wait?.(reading) ?? reading);
          if (
            !rows.some((row) =>
              row.id === input.sessionID &&
              target.sessionAdmission!.claim(row.id, row.parentID)
            )
          ) {
            throw new HarnessError("session", "That session is not available.");
          }
        }
        const { branchScope, branchConsent, afterRecall, ...body } = input;
        const payload = canonicalRequest(body);
        const fingerprint = await requestFingerprint(canonicalRequest(input));
        const owner = branchScope && {
          ...branchScope,
          principal: ctx.execution?.principal ?? this.#principal,
          profile: await sha256(branchScope.profile),
        };
        return localWrite(ctx, (tx) => {
          const state = this.#store.enqueue({
            ...scope(input),
            messageID: input.messageID,
            intent: input.delivery === "steer" ? "steer" : "queue",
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
          const queued = this.#store.consent(
            target.sessionID,
            target.messageID,
            target.boundary,
            tx,
          );
          if (queued) this.#after(tx, target.sessionID);
          return { queued };
        }, retried),
    });
    rpc.register("session.outbox.input", {
      legacyCapability: "prompt",
      params: identity,
      execution: readExecution(scope),
      handler: (_, target) => {
        const row = this.#entry(target);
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
        this.#store.active(sessionID)
          .filter((row) =>
            row.state === "rejected" && row.reason === stoppedBeforeStart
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
      handler: (ctx, target) =>
        localWrite(ctx, (tx) => {
          const rows = this.#store.active(target.sessionID).filter((row) =>
            target.messages.includes(row.messageID)
          );
          if (
            rows.length !== target.messages.length ||
            rows.some((row) => !this.#recallable(row))
          ) return { recalled: false };
          for (const row of rows) {
            this.#store.recall(target.sessionID, row.messageID, tx);
          }
          this.#after(
            tx,
            target.sessionID,
            rows.map(({ messageID }) => ({ messageID, state: "recalled" })),
          );
          return { recalled: true };
        }, recalled),
    });
    rpc.register("session.outbox.retry", {
      legacyCapability: "prompt",
      params: identity,
      execution: localExecution(scope, retried),
      handler: (ctx, target) =>
        localWrite(ctx, (tx) => {
          const row = this.#entry(target);
          const queued = row?.state === "uncertain" && this.#recallable(row) &&
            this.#store.change(
              target.sessionID,
              target.messageID,
              "uncertain",
              "queued",
              tx,
            );
          if (queued) this.#after(tx, target.sessionID);
          return { queued };
        }, retried),
    });
    if (db.availability.status().degraded) this.storageRecovered();
  }
  /** Retire dispatch eligibility before the native abort can publish idle.
   * Leave the input available for the normal durable Recall handoff. */
  stopPending(id: string): void {
    this.#store.db.write((tx) => {
      for (const row of this.#store.active(id)) {
        if (row.state === "queued" || row.state === "needs-consent") {
          this.#store.change(
            id,
            row.messageID,
            row.state,
            "rejected",
            tx,
            stoppedBeforeStart,
          );
        }
      }
      this.#after(tx, id);
    });
  }
  #entry(target: OutboxID): OutboxRecord | undefined {
    return this.#store.active(target.sessionID).find((row) =>
      row.messageID === target.messageID
    );
  }
  #unpack(row: OutboxRecord): OutboxPrompt {
    return JSON.parse(this.#store.readPayload(row)) as OutboxPrompt;
  }
  #recallable(row: OutboxRecord): boolean {
    return row.state === "queued" || row.state === "rejected" ||
      row.state === "needs-consent" ||
      row.state === "uncertain" &&
        this.#idle(row.sessionID) && this.#absent.has(row.messageID);
  }
  #idle(id: string): boolean {
    return this.rpc.harnessConnected(this.index.projectInstance(id)) &&
      idle(this.index.getMetadata(id));
  }
  #after(tx: StoreWrite, id: string, settled?: OutboxFrame["settled"]): void {
    this.#store.db.afterCommit(tx, () => {
      this.#publish(id, settled ? { settled } : undefined);
      this.#pulse(id);
    });
  }
  #publish(id: string, changes?: OutboxChanges): void {
    if (this.#stop.signal.aborted) return;
    if (this.#store.active(id).length) this.#sessions.add(id);
    else {
      this.#sessions.delete(id);
      this.#hydrated.delete(id);
    }
    for (const listener of this.#listeners) listener(id, changes);
  }
  #change(
    row: OutboxRecord,
    to: Exclude<PromptOutboxState, "recalled" | "needs-consent">,
    reason?: string,
    rejection?: PublicFailure,
  ): boolean {
    const changed = this.#store.change(
      row.sessionID,
      row.messageID,
      row.state,
      to,
      undefined,
      reason,
    );
    if (changed) {
      this.#absent.delete(row.messageID);
      this.#publish(
        row.sessionID,
        to === "forwarded"
          ? { settled: [{ messageID: row.messageID, state: to }] }
          : rejection
          ? { rejection: { messageID: row.messageID, failure: rejection } }
          : undefined,
      );
    }
    return changed;
  }

  #sameObservation(row: OutboxRecord): boolean {
    const current = this.#entry(row);
    return current?.state === row.state &&
      current.fingerprint === row.fingerprint &&
      current.createdAt === row.createdAt;
  }

  async #checkSubmission(
    id: OutboxID,
    signal: AbortSignal,
    wait: (read: Promise<PromptEvidence>) => Promise<PromptEvidence>,
  ): Promise<PromptEvidence> {
    const row = this.#entry(id);
    if (row?.state === "rejected" && row.reason === nativePromptAbsent) {
      return { state: "absent" };
    }
    // An outbox receipt (including a tombstone) takes precedence over a
    // browser checkpoint's direct native observation.
    if (row ? row.state !== "uncertain" : this.#status(id)) {
      return { state: "unavailable" };
    }
    const current = AbortSignal.any([signal, this.#stop.signal]);
    const evidence = await wait(this.#exactEvidence(id, current));
    current.throwIfAborted();
    if (row) {
      if (!this.#sameObservation(row)) return { state: "unavailable" };
      if (evidence.state === "absent") {
        this.#change(row, "rejected", nativePromptAbsent);
      } else if (evidence.state === "present") {
        this.#change(row, "forwarded");
      }
    } else if (this.#status(id)) return { state: "unavailable" };
    return evidence;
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

  #observeForwarding(row: OutboxRecord, target: SessionTarget): void {
    const exact = target.harness.capabilities.prompt?.checkSubmission;
    if (exact && row.state === "forwarding") return;
    const key = JSON.stringify([row.sessionID, row.messageID]);
    if (this.#observing.has(key)) {
      this.#observing.set(key, true);
      return;
    }
    this.#observing.set(key, false);
    const read = exact
      ? this.#observeExactPresence(row, target)
      : this.#observeLegacyHistory(row, target);
    void read.catch((cause) => {
      if (!this.#stop.signal.aborted) this.diagnostic(cause);
    }).finally(() => {
      const dirty = this.#observing.get(key);
      this.#observing.delete(key);
      if (!dirty || this.#stop.signal.aborted) return;
      const next = this.#entry(row);
      if (next?.state === "uncertain" || next?.state === "forwarding") {
        this.#observeForwarding(next, target);
      }
    });
  }

  async #observeExactPresence(row: OutboxRecord, target: SessionTarget) {
    const signal = this.#stop.signal;
    const evidence = await this.#exactEvidence(row, signal, target);
    signal.throwIfAborted();
    if (evidence.state === "present" && this.#sameObservation(row)) {
      this.#change(row, "forwarded");
    }
  }

  async #observeLegacyHistory(row: OutboxRecord, target: SessionTarget) {
    const { sessionID: id, messageID } = row;
    const signal = this.#stop.signal;
    const wasIdle = this.#idle(id);
    const core = target.harness.core;
    let before: MessageCursor | undefined;
    let found = false;
    do {
      const opts = { before };
      const page = await (core.snapshotMessages?.(id, opts, signal) ??
        core.listMessages(id, opts, signal));
      signal.throwIfAborted();
      found = page.items.some((message) =>
        message.id === messageID && message.role === "user"
      );
      before = page.older ?? undefined;
    } while (!found && before);
    if (!this.#sameObservation(row)) return;
    if (found) {
      if (this.#change(row, "forwarded")) this.#pulse(id);
    } else if (row.state === "uncertain" && wasIdle && this.#idle(id)) {
      if (!this.#absent.has(messageID)) {
        this.#absent.add(messageID);
        this.#publish(id);
      }
    } else if (this.#absent.delete(messageID)) this.#publish(id);
  }

  async #checkBranch(
    row: OutboxRecord,
    target: SessionTarget,
    wait: <T>(result: Promise<T>) => Promise<T>,
    signal: AbortSignal,
  ): Promise<{ boundary: string | null } | undefined> {
    const core = target.harness.core;
    const session = await wait(core.getSession(row.sessionID, signal, "send"));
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
    if (!sameBranchAdmission(row, this.#entry(row))) return;
    if (verdict.kind === "forward") {
      return { boundary: promptBranchBoundary(session) };
    }
    if (verdict.kind === "retired") {
      if (
        this.#change(
          row,
          "rejected",
          "The staged conversation is no longer active.",
        )
      ) {
        this.#pulse(row.sessionID);
      }
      return;
    }
    if (
      this.#store.requireConsent(
        row.sessionID,
        row.messageID,
        verdict.boundary,
        "Earlier conversation not saved. Send anyway or Edit.",
      )
    ) this.#publish(row.sessionID);
  }
  #pulse(id: string): void {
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
      row && row.activityAuthority !== "stale" &&
        row.activityAuthority !== "unknown"
    ) return;
    // An idle session outside the reconnect inventory can still have an old
    // activity snapshot. Request only the queued session, once per generation.
    this.#hydrated.set(id, generation);
    await core.hydrate([id], signal);
  }

  async #advance(id: string): Promise<void> {
    const signal = this.#stop.signal;
    signal.throwIfAborted();
    const instance = this.index.projectInstance(id);
    if (!this.rpc.harnessConnected(instance)) return;
    if (!this.#store.active(id).length) return;
    const target = this.rpc.context.sessionTarget(id);
    if (target.available === false) return;
    await this.#hydrateForGeneration(id, instance, target, signal);
    signal.throwIfAborted();
    if (!this.rpc.harnessConnected(instance)) return;
    const queue = this.#store.active(id);
    for (const row of queue) {
      if (row.state === "uncertain" || row.state === "forwarding") {
        this.#observeForwarding(row, target);
      }
    }
    if (queue.some((row) => row.state === "forwarding")) return;
    const ready = () => this.#idle(id);
    const steer = (row: OutboxRecord) =>
      row.intent === "steer" &&
      !!target.harness.capabilities.promptDelivery &&
      this.index.getMetadata(id)?.status === "busy";
    const next = queue.find((row) =>
      row.state === "needs-consent" ||
      row.state === "queued" && (ready() || steer(row))
    );
    if (next && (ready() || steer(next))) {
      await this.#lane!.sessionEffect(
        this.#principal,
        id,
        signal,
        async (wait) => {
          if (!ready() && !steer(next)) return;
          if (!sameBranchAdmission(next, this.#entry(next))) return;
          const checked = await this.#checkBranch(next, target, wait, signal);
          if (!checked || !ready() && !steer(next)) return;
          if (!sameBranchAdmission(next, this.#entry(next))) return;
          if (!this.#change(next, "forwarding")) return;
          const forwarding = { ...next, state: "forwarding" as const };
          const port = capability(target, "prompt");
          let attempted = false;
          function observePrompt(progress: { code?: string }): void {
            if (progress.code === "prompt-attempted") attempted = true;
          }
          async function checkAtPost(): Promise<void> {
            await assertPromptBranchCurrent(
              checked!.boundary,
              () => target.harness.core.getSession(id, signal, "send"),
              signal,
            );
          }
          try {
            const work = port.prompt({
              ...this.#unpack(next),
              delivery: steer(next) ? "steer" : "idle",
            }, {
              signal,
              key: {
                key: next.messageID,
                clientID: "outbox",
                window: "outbox",
                origin: "composer",
              },
              progress: observePrompt,
              beforeEffect: () => Promise.resolve(signal.throwIfAborted()),
              beforePrompt: checkAtPost,
              checkpoint: () => Promise.resolve(),
            });
            const receipt = await wait(work);
            signal.throwIfAborted();
            if (
              receipt?.messageID === next.messageID &&
              receipt.state !== "accepted"
            ) {
              this.#change(forwarding, "forwarded");
            } else if (!receipt || receipt.messageID !== next.messageID) {
              this.#change(forwarding, "uncertain");
              this.#pulse(id);
            }
          } catch (cause) {
            if (signal.aborted) return;
            if (
              !attempted && cause instanceof OperationFailure &&
              (cause.code === promptBranchChanged ||
                cause.outcome === "unavailable")
            ) {
              // The store retains consent_boundary across this transition.
              // Recheck the same consent against the new native stage.
              this.#change(forwarding, "queued");
              if (cause.code === promptBranchChanged) this.#pulse(id);
              return;
            }
            if (
              cause instanceof OperationFailure && cause.outcome === "rejected"
            ) {
              this.#change(
                forwarding,
                cause.code === "session.busy" ? "queued" : "rejected",
                cause.code === "session.busy"
                  ? undefined
                  : cause.facts?.reason ??
                    "The prompt was rejected before delivery.",
                cause.code === "session.busy"
                  ? undefined
                  : retainedOutboxRejection(cause),
              );
            } else {
              this.#change(forwarding, "uncertain");
              this.#pulse(id);
            }
          }
        },
      );
    }
  }
}
