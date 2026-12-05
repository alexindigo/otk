// SPDX-License-Identifier: LGPL-3.0-only
import {
  type OutboxItem,
  type OutboxWriteReceipt,
  type PromptDelivery,
  type PromptEvidence,
  type PromptInput,
  type PublicFailure,
  randomID,
  type SubmissionReceipt,
  type UserMessage,
  type WithdrawReceipt,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { TranscriptOwner } from "./transcript.ts";
import type { Selection } from "./session.ts";
import { RequestFailure } from "./failures.ts";
import { pendingMessage, type PendingSend } from "./pending-send.ts";
import { serialize } from "./draft-content.ts";
import type { LocalPromptRecord } from "./prompt-record.ts";
import { refusedSend, type SendOutcome } from "./send-outcome.ts";
import type { ClientIntent, Operation } from "./requests.ts";
import type { DraftRecovery } from "./drafts.ts";
import type { Feedback } from "./failures.ts";
import {
  operationFailure,
  operationNotice,
  type OperationReportPort,
  presentFailure,
} from "./failure-features.ts";

export const SEND_OBSERVATION_MS = 10_000;
type Phase =
  | "preparing"
  | "queued"
  | "dispatching"
  | "confirmed"
  | "started"
  | "failed"
  | "unconfirmed"
  | "withdrawn";
export interface SendPresentation {
  readonly phase: Phase;
  readonly label?: string;
  readonly recall?: () => void;
  readonly sendAgain?: () => void;
  readonly recalling?: boolean;
  readonly consent?: {
    text: string;
    actions: readonly { key: string; label: string; run(): void }[];
  };
}
export type SendNotice = Feedback & { secondaryAction?: Feedback["action"] };
type Notice = (id: string, feedback?: SendNotice) => void;
export interface SendCustody {
  admittedByServer?(): void;
  admit?(messageID: string, check: () => void, intent?: ClientIntent): void;
  outcome(value: SendOutcome): boolean | void;
  recovery?(): DraftRecovery | undefined;
}
export interface SendDispatch {
  (intent?: ClientIntent): void;
  track(
    operation: Operation<SubmissionReceipt | null>,
  ): Promise<SubmissionReceipt | null>;
}
export type SubmissionResult = SubmissionReceipt | {
  outbox: OutboxWriteReceipt;
} | null;
type Action = (dispatch: SendDispatch) => Promise<SubmissionResult>;
const waitForIdle = Symbol("wait for native idle");
const absentFailure = "send.native-absent";
export interface QueueAdmission {
  readonly server?: true;
  readonly prompt: PromptInput;
  /** Current facts, not the selected tab or any later editable input. */
  ready(): "wait" | "runnable" | "steer" | "unknown" | "unavailable";
  /** A cold catalog is not proof of absence. Check the exact restored target. */
  missingOnRestore?(): Promise<boolean>;
}
export interface DeliveryReceipt {
  id: string;
  messageID?: string;
  phase: "submitted" | "accepted" | "queued" | "admitted" | "presented";
  clock?: import("@otk/protocol").ContentClock;
  feedback?: Feedback;
  entry?: boolean;
}
export interface SavedSend {
  awaitingOutbox?: true;
  id: string;
  messageID?: string;
  entry?: PendingSend;
  prompt?: PromptInput;
  forwarded: boolean;
  attempted: boolean;
  phase: Phase;
  mode?: PromptDelivery;
  intent?: ClientIntent;
  failure?: PublicFailure;
  dismissedFailure?: string;
}
interface Record extends SavedSend {
  action?: Action;
  queue?: QueueAdmission;
  custody?: SendCustody;
  taken?: boolean;
  result?: SubmissionReceipt | null;
  exchangeFinished?: boolean;
  done: ReturnType<typeof Promise.withResolvers<SendOutcome>>;
  exchange: ReturnType<typeof Promise.withResolvers<void>>;
  timer?: unknown;
  untrack?: () => void;
  check?: Promise<void>;
  exactCheck?: Promise<void>;
  withdrawal?: Promise<Withdrawal>;
  busyWitness?: boolean;
  nativeWait?: boolean;
  recorded?: boolean;
  stopUnconfirmed?: boolean;
  retractFailure?: () => void;
}
type Withdrawal = {
  messageID: string;
  state: WithdrawReceipt["state"];
  custody: boolean;
  restored?: true;
};
export interface SessionDelivery {
  localPrompt(row: LocalPromptRecord): void;
  clearLocalPrompt(messageID: string): void;
  adoptOutboxItem(item: OutboxItem): void;
  outbox(
    items: readonly OutboxItem[],
    settled?: import("@otk/protocol").OutboxFrame["settled"],
  ): void;
  readonly state: {
    receipts: readonly DeliveryReceipt[];
    follow: number;
    last?: DeliveryReceipt;
    unstarted: readonly { id: string; messageID: string; stopping: boolean }[];
  };
  subscribe(listener: () => void): () => void;
  send(
    action: Action,
    entry?: PendingSend,
    messageID?: string,
    custody?: SendCustody,
    queue?: QueueAdmission,
  ): Promise<SendOutcome>;
  presentation(messageID: string): SendPresentation | undefined;
  checkSend(messageID: string): Promise<void>;
  ownsFailure(diagnosticID: string): boolean;
  submitted(messageID: string): boolean;
  resume(
    saved: PendingSend | { messageID: string },
    result?: Promise<SubmissionReceipt | null>,
    custody?: SendCustody,
  ): void;
  restore(
    saved: SavedSend,
    result?: Promise<SubmissionReceipt | null>,
    custody?: SendCustody,
    action?: Action,
    queue?: QueueAdmission,
  ): Promise<SendOutcome>;
  snapshot(): readonly SavedSend[];
  presented(ids: readonly string[]): void;
  reload(): Promise<void>;
  withdraw(): Promise<readonly Withdrawal[]>;
  stop(): void;
}

export function createSessionDelivery(input: {
  target: Selection;
  title(): string | undefined;
  transcript(): TranscriptOwner | undefined;
  withdraw?(messageID: string): Promise<WithdrawReceipt>;
  checkSubmission?(messageID: string): Promise<PromptEvidence>;
  recallOutbox?(messageID: string): Promise<boolean>;
  retryOutbox?(messageID: string): Promise<boolean>;
  consentOutbox?(messageID: string, boundary: string): Promise<boolean>;
  localRecord?(messageID: string): LocalPromptRecord | undefined;
  editPrompt?(id: string): void;
  retryPrompt?(id: string): Promise<SendOutcome> | undefined;
  interruptLateStart?(): void;
  committed?(message: UserMessage): void;
  notice?: Notice;
  reportOperation?: OperationReportPort;
  working?(): boolean;
  observeReady?(listener: () => void): () => void;
  factory?: StateFactory;
  clock?: {
    set(run: () => void, ms: number): unknown;
    clear(timer: unknown): void;
  };
}): SessionDelivery {
  const records = new Map<string, Record>();
  const serverRows = new Map<string, OutboxItem>();
  const recalling = new Set<string>();
  const binding = (input.factory ?? createState)({ revision: 0 });
  const changed = () => binding.update((value) => value.revision++);
  const clock = input.clock ?? {
    set: (run: () => void, ms: number) => setTimeout(run, ms),
    clear: (timer: unknown) =>
      clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  let follow = 0, stopped = false, scheduled = false;
  let transcript: TranscriptOwner | undefined;
  let releaseTranscript: (() => void) | undefined;
  let releaseReady: (() => void) | undefined;

  const current = (record: Record) =>
    !stopped && records.get(record.id) === record;
  const serverEntry = (row: OutboxItem): PendingSend => ({
    intent: transcript?.projection.entry(row.messageID)?.send?.intent ?? {
      key: row.messageID,
      clientID: "outbox",
    },
    phase: "pending",
    message: {
      ...pendingMessage(row.messageID, input.target.sessionID, row.parts),
      time: { created: row.createdAt },
    },
  });
  function localPrompt(row: LocalPromptRecord): void {
    bind();
    const id = row.messageID;
    if (serverRows.has(id) || transcript?.projection.committed(id)) return;
    // This entry is a view projection; only the prompt owner checkpoints it.
    transcript?.send?.({
      intent: { key: id, clientID: "local-prompt" },
      phase: row.phase === "not-sent" ? "failed" : "pending",
      message: pendingMessage(
        id,
        input.target.sessionID,
        serialize(row.content),
      ),
    });
    changed();
  }
  function clearLocalPrompt(id: string): void {
    if (!serverRows.has(id) && !transcript?.projection.committed(id)) {
      transcript?.cancelSend?.(id);
    }
    changed();
  }
  function projectOutboxItem(item: OutboxItem): void {
    serverRows.set(item.messageID, item);
    if (!transcript?.projection.committed(item.messageID)) {
      transcript?.send?.(serverEntry(item));
    }
  }
  function adoptOutboxItem(item: OutboxItem): void {
    bind();
    // A subscribed row or committed message is already driving the bubble.
    if (
      serverRows.has(item.messageID) ||
      transcript?.projection.committed(item.messageID)
    ) return;
    projectOutboxItem(item);
    changed();
  }
  const disconnectObservation = (record: Record) => {
    if (record.timer !== undefined) clock.clear(record.timer);
    record.timer = undefined;
    record.untrack?.();
    record.untrack = undefined;
  };
  const resolved = (record: Record) =>
    ["confirmed", "started", "withdrawn"].includes(record.phase);
  const terminal = (record: Record) =>
    record.phase === "failed" || record.phase === "withdrawn";
  function retractNotice(record: Record): void {
    record.retractFailure?.();
    record.retractFailure = undefined;
    if (!input.reportOperation) input.notice?.(record.id);
  }
  const clearNotice = (record: Record) => {
    if (!record.failure) return;
    record.failure = undefined;
    record.dismissedFailure = undefined;
    retractNotice(record);
  };
  const retireFailure = (record: Record) => {
    if (!current(record) || record.phase !== "failed") return;
    records.delete(record.id);
    clearNotice(record);
    if (record.messageID) transcript?.cancelSend?.(record.messageID);
    changed();
  };
  const nativePrompt = (record: Record) => {
    const id = record.messageID;
    const message = id
      ? transcript?.projection.state.messagesByID[id]
      : undefined;
    return id && message?.role === "user" &&
        message.sessionID === input.target.sessionID &&
        transcript?.projection.committed(id)
      ? message
      : undefined;
  };
  const sendFailure = (
    record: Record,
    code: string,
    reason: string,
    unknown = false,
  ): PublicFailure => ({
    code,
    diagnosticID: record.id,
    retry: "none",
    facts: {
      actionLabel: "Sending prompt",
      target: { ...input.target, label: input.title() },
      ...(unknown
        ? {
          outcome: "unknown",
          recovery: "Check this send before sending it again.",
        }
        : {}),
      reason,
    },
  });
  function failureEpisode(record: Record): string | undefined {
    const failure = record.failure;
    return failure && `${record.phase}/${failure.code}`;
  }
  function dismissFailure(record: Record, episode: string): void {
    if (
      !current(record) || failureEpisode(record) !== episode ||
      record.dismissedFailure === episode
    ) return;
    record.dismissedFailure = episode;
    retractNotice(record);
    changed();
  }
  const feedback = (record: Record): SendNotice | undefined => {
    if (!record.failure || resolved(record) || record.phase === "queued") {
      return;
    }
    const shown = presentFailure(record.failure, { surface: "notification" });
    const recovery = record.custody?.recovery?.();
    const episode = failureEpisode(record)!;
    const retiresCapture = record.failure.code === "send.not-submitted" ||
      record.failure.code === absentFailure;
    function dismiss() {
      if (retiresCapture && !record.entry && !recovery) retireFailure(record);
      else dismissFailure(record, episode);
    }
    const recover = (run: () => void) => () => {
      run();
      if (retiresCapture) retireFailure(record);
      else {
        clearNotice(record);
        changed();
      }
    };
    const action = record.phase === "unconfirmed" && !record.stopUnconfirmed
      ? { label: "Check send", run: () => checkExact(record) }
      : recovery
      ? {
        label: "Recover draft",
        run: retiresCapture ? recover(recovery.run) : recovery.run,
      }
      : undefined;
    return {
      ...shown,
      action,
      dismiss,
      secondaryAction: recovery &&
        { label: "Discard draft", run: recover(recovery.discard) },
    };
  };
  function presentSendFailure(record: Record): SendPresentation | undefined {
    if (!record.entry || !record.failure) return;
    const absent = record.failure.code === absentFailure;
    const action = feedback(record)?.action;
    if (!absent && !action) return;
    function runAction() {
      void action?.run();
    }
    return {
      phase: record.phase,
      consent: {
        text: record.phase === "unconfirmed"
          ? "Checking whether this was sent"
          : "Not sent",
        actions: action
          ? [{
            key: action.label === "Check send" ? "check-send" : "recover-draft",
            label: action.label,
            run: runAction,
          }]
          : [],
      },
    };
  }
  const notifyFailure = (id: string, episode: string, value: SendNotice) => {
    if (!input.reportOperation) return input.notice?.(id, value);
    const options = {
      occurrence: `send/${input.target.sessionID}/${id}/${episode}`,
      facts: { target: input.target },
      recover: value.action,
      discard: value.secondaryAction,
      dismiss: value.dismiss,
    };
    return input.reportOperation(
      value.failure?.value.code === "send.not-submitted" ||
        value.failure?.value.code === absentFailure
        ? operationNotice(
          "warning",
          value.failure.value.code === absentFailure
            ? "Not sent"
            : "Prompt not sent",
          {
            ...options,
            cause: value,
          },
        )
        : operationFailure(value, options),
    );
  };
  const publishFailure = (record: Record) => {
    if (record.failure?.code === absentFailure && record.entry) return;
    const episode = failureEpisode(record);
    if (!episode || record.dismissedFailure === episode) return;
    const value = feedback(record);
    if (value) {
      record.retractFailure = notifyFailure(record.id, episode, value) ||
        record.retractFailure;
    }
  };

  const check = (record: Record): Promise<void> => {
    if (!current(record) || resolved(record) || terminal(record)) {
      return Promise.resolve();
    }
    if (record.check) return record.check;
    const work = Promise.resolve().then(async () => {
      if (!current(record) || resolved(record)) return;
      bind();
      await (record.messageID
        ? transcript?.reconcile([record.messageID])
        : transcript?.refetch());
    }).catch((cause) => {
      console.debug("Send observation could not get the native record", cause);
    }).finally(() => {
      if (record.check === work) record.check = undefined;
      inspect();
    });
    record.check = work;
    return work;
  };
  function checkExact(record: Record): Promise<void> {
    if (!current(record) || record.phase !== "unconfirmed") {
      return Promise.resolve();
    }
    const id = record.messageID, read = input.checkSubmission;
    // Older commands and shells can have a proposed browser ID that the
    // native operation never used. Only a normal prompt checkpoint binds it.
    if (
      !id || !read || !record.forwarded || record.awaitingOutbox ||
      record.prompt?.mode !== "normal"
    ) {
      return check(record);
    }
    if (record.exactCheck) return record.exactCheck;
    const work = (async () => {
      // The timeout notice can precede the end of the original exchange.
      // Only its settled exact identity may prove negative delivery.
      await record.exchange.promise;
      if (
        !current(record) || record.phase !== "unconfirmed" || record.withdrawal
      ) return;
      const evidence = await read(id);
      if (
        !current(record) || record.phase !== "unconfirmed" || record.withdrawal
      ) return;
      applyExactEvidence(record, id, evidence);
    })().catch(() => {}).finally(() => {
      if (record.exactCheck === work) record.exactCheck = undefined;
    });
    record.exactCheck = work;
    // Retain V1's positive transcript observation if exact absence is unsupported.
    void check(record);
    return work;
  }
  function applyExactEvidence(
    record: Record,
    id: string,
    evidence: PromptEvidence,
  ) {
    if (evidence.state === "absent") {
      const reason = "The prompt was not found in the native session.";
      clearNotice(record);
      fail(record, {
        kind: "failed",
        certainty: "definite",
        verifiedAbsent: true,
        reason,
        failure: sendFailure(record, absentFailure, reason),
      });
    } else if (
      evidence.state === "present" && evidence.receipt.messageID === id
    ) {
      if (evidence.receipt.state === "queued") {
        clearNotice(record);
        admitQueue(record, evidence.receipt.delivery);
      } else if (evidence.receipt.state === "started") {
        disconnectObservation(record);
        clearNotice(record);
        record.phase = "started";
        const outcome = { kind: "started", messageID: id } as const;
        record.custody?.outcome(outcome);
        record.done.resolve(outcome);
        changed();
        inspect();
      }
    }
  }
  const fail = (
    record: Record,
    value: Extract<
      SendOutcome,
      { kind: "failed" | "unconfirmed" | "refused" | "canceled" }
    >,
  ) => {
    if (
      !current(record) || resolved(record) ||
      record.phase === "queued" && record.nativeWait &&
        !(value.kind === "unconfirmed" && value.stop)
    ) return;
    disconnectObservation(record);
    if (value.kind === "canceled") {
      record.phase = "withdrawn";
      if (record.messageID) transcript?.cancelSend?.(record.messageID);
      clearNotice(record);
      record.custody?.outcome(value);
      record.done.resolve(value);
      records.delete(record.id);
      changed();
      schedule();
      return;
    }
    const uncertain = value.kind === "unconfirmed" ||
      value.kind === "failed" && value.certainty === "uncertain";
    const previousEpisode = failureEpisode(record);
    record.phase = uncertain ? "unconfirmed" : "failed";
    const fallback = sendFailure(
      record,
      uncertain ? "send.unconfirmed" : "send.refused",
      value.reason,
      uncertain,
    );
    record.failure = value.failure
      ? {
        ...value.failure,
        facts: { ...fallback.facts, ...value.failure.facts },
      }
      : fallback;
    if (previousEpisode && previousEpisode !== failureEpisode(record)) {
      retractNotice(record);
    }
    record.custody?.outcome(value);
    record.done.resolve(value);
    publishFailure(record);
    changed();
    schedule();
  };
  const interruptedBeforeDispatch = (record: Record, reason: string) => {
    record.action = undefined;
    record.exchange.resolve();
    fail(record, {
      kind: "refused",
      reason,
      failure: sendFailure(record, "send.not-submitted", reason),
    });
  };
  const attempt = (record: Record) => {
    if (
      !current(record) || record.attempted || resolved(record) ||
      record.nativeWait || terminal(record)
    ) return;
    record.attempted = true;
    record.timer = clock.set(() => {
      record.timer = undefined;
      // A lost read response must not also hold the UI verdict forever. Keep
      // the in-flight read attached; its late evidence still wins.
      void check(record);
      inspect();
      if (
        !current(record) || record.phase !== "dispatching" || record.withdrawal
      ) return;
      fail(record, {
        kind: "unconfirmed",
        reason:
          "The message has not been observed in the native session within ten seconds.",
      });
    }, SEND_OBSERVATION_MS);
  };
  const admitQueue = (record: Record, mode?: PromptDelivery) => {
    if (
      !current(record) || resolved(record) || terminal(record) ||
      !record.messageID
    ) return;
    const next = mode ?? record.mode;
    if (
      record.phase === "queued" && record.nativeWait && record.mode === next
    ) return;
    record.nativeWait = true;
    record.mode = next;
    record.phase = "queued";
    disconnectObservation(record);
    clearNotice(record);
    record.done.resolve({ kind: "accepted", messageID: record.messageID });
    changed();
  };
  function settleStarted(record: Record, messageID: string) {
    record.phase = "started";
    disconnectObservation(record);
    clearNotice(record);
    if (record.withdrawal) input.notice?.(`${record.id}/recall`);
    const outcome = { kind: "started", messageID } as const;
    record.custody?.outcome(outcome);
    record.done.resolve(outcome);
  }
  const confirm = (record: Record, message: UserMessage) => {
    if (message.inbox) {
      admitQueue(record, message.inbox.delivery);
      return;
    }
    if (record.phase !== "started" && record.phase !== "confirmed") {
      const waiting = record.nativeWait;
      record.phase = "confirmed";
      disconnectObservation(record);
      clearNotice(record);
      record.custody?.outcome({ kind: "committed", messageID: message.id });
      if (record.entry || record.exchangeFinished) {
        record.done.resolve({ kind: "committed", messageID: message.id });
      }
      changed();
      if (waiting) input.notice?.(`${record.id}/recall`);
    }
    if (!record.recorded && message.model && input.committed) {
      record.recorded = true;
      try {
        input.committed(message);
      } catch (cause) {
        console.error("Prompt admission bookkeeping", cause);
      }
    }
    if (
      record.phase !== "started" && !record.withdrawal &&
      transcript?.projection.startedExact(message.id)
    ) {
      record.phase = "started";
      record.custody?.outcome({ kind: "started", messageID: message.id });
      if (record.entry || record.exchangeFinished) {
        record.done.resolve({ kind: "started", messageID: message.id });
      }
      if (record.stopUnconfirmed) input.interruptLateStart?.();
      changed();
    }
  };
  const inspect = () => {
    if (stopped) return;
    for (const record of records.values()) {
      if (record.phase === "withdrawn") continue;
      const message = nativePrompt(record);
      if (message && !record.awaitingOutbox) confirm(record, message);
      if (record.phase === "started" && input.working?.()) {
        record.busyWitness = true;
      }
      if (
        record.phase === "started" &&
        (record.entry || record.exchangeFinished) &&
        (!record.queue || settledTurn(record)) &&
        (!input.committed || record.recorded || !record.entry)
      ) {
        records.delete(record.id);
        changed();
      }
    }
    schedule();
  };
  const bind = () => {
    const next = input.transcript();
    if (next !== transcript) {
      releaseTranscript?.();
      transcript = next;
      for (const row of serverRows.values()) {
        if (!next?.projection.committed(row.messageID)) {
          next?.send?.(serverEntry(row));
        }
      }
      for (const record of records.values()) {
        if (
          record.entry && record.phase !== "withdrawn" &&
          !next?.projection.committed(record.entry.message.id)
        ) {
          next?.send?.(record.entry);
        }
      }
      releaseTranscript = next?.subscribe(inspect);
    }
    inspect();
  };
  const settledTurn = (record: Record): boolean => {
    if (input.working?.()) return false;
    // A short gap after forwarding/assistant creation is not permission for
    // V1 to write the next prompt through to the original runner.
    return !!record.messageID &&
      (record.busyWitness === true ||
        transcript?.projection.finished(record.messageID) === true);
  };
  const blocks = (record: Record) =>
    !terminal(record) && record.phase !== "unconfirmed" &&
    (record.phase !== "started" || !settledTurn(record));
  const eligibility = (record: Record): ReturnType<QueueAdmission["ready"]> => {
    if (record.awaitingOutbox) return "runnable";
    const ready = record.queue?.ready() ?? "runnable";
    if (ready === "unavailable") return ready;
    if (ready === "wait" || ready === "unknown" && record.phase === "queued") {
      return "wait";
    }
    for (const previous of records.values()) {
      if (previous === record) break;
      if (!blocks(previous)) continue;
      // Only the explicitly requested steer may join a forwarded turn.
      if (ready === "steer" && previous.forwarded) continue;
      return "wait";
    }
    return ready;
  };
  function schedule() {
    if (
      scheduled || stopped ||
      ![...records.values()].some((record) => !!record.action)
    ) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const record of records.values()) {
        if (!record.action || record.withdrawal) continue;
        const ready = eligibility(record);
        if (ready === "wait") break;
        if (ready === "unavailable") {
          interruptedBeforeDispatch(record, "The session is unavailable.");
          continue;
        }
        launch(record);
        break;
      }
    });
  }

  const take = (record: Record, intent?: ClientIntent) => {
    if (record.taken || !record.messageID) return;
    record.intent = intent ?? record.entry?.intent;
    record.custody?.admit?.(
      record.messageID,
      () => void checkExact(record),
      record.intent,
    );
    record.taken = true;
  };
  const launch = (record: Record) => {
    const action = record.action;
    if (!action || !current(record)) return;
    record.action = undefined;
    let tracked = false;
    const dispatch = Object.assign((intent?: ClientIntent) => {
      if (!current(record) || record.withdrawal || terminal(record)) {
        throw new Error("The send is no longer pending.");
      }
      if (record.forwarded) return;
      if (record.awaitingOutbox) {
        record.intent = intent ?? record.entry?.intent;
        record.phase = "dispatching";
        changed();
        return;
      }
      const ready = record.queue?.ready();
      if (ready === "unavailable") {
        interruptedBeforeDispatch(record, "The session is unavailable.");
        throw new Error("The send is no longer pending.");
      }
      if (
        ready === "wait" || ready === "unknown" && record.phase === "queued"
      ) {
        throw waitForIdle;
      }
      take(record, intent);
      record.forwarded = true;
      record.phase = "dispatching";
      changed();
      // Standalone callers can use the callback directly as their effect fence.
      if (!record.queue) attempt(record);
    }, {
      track(operation: Operation<SubmissionReceipt | null>) {
        tracked = true;
        const progress = () => {
          if (operation.state.progress?.code === "prompt-attempted") {
            attempt(record);
          }
        };
        const unsubscribe = operation.subscribe(progress);
        record.untrack = unsubscribe;
        progress();
        return operation.result;
      },
    });
    void (async () => {
      try {
        const result = await action(dispatch);
        record.exchangeFinished = true;
        if (result && "outbox" in result) {
          if (!current(record) || terminal(record)) return;
          if (record.messageID !== result.outbox.messageID) {
            throw new Error(
              "The server returned a receipt for a different prompt.",
            );
          }
          disconnectObservation(record);
          const id = result.outbox.messageID;
          record.custody?.admittedByServer?.();
          record.custody?.outcome({ kind: "started", messageID: id });
          record.custody = undefined;
          record.awaitingOutbox = undefined;
          record.prompt = undefined;
          record.queue = undefined;
          record.forwarded = true;
          record.phase = "dispatching";
          record.done.resolve({ kind: "accepted", messageID: id });
          changed();
          inspect();
          return;
        }
        record.result = result;
        if (!current(record) || terminal(record)) return;
        if (result && result.state !== "unconfirmed" && !record.entry) {
          record.messageID = result.messageID;
        }
        if (record.withdrawal) return;
        bind();
        if (!current(record) || resolved(record)) {
          if (record.messageID) {
            record.done.resolve({
              kind: "committed",
              messageID: record.messageID,
            });
          }
          return;
        }
        if (result?.state === "started" && record.messageID) {
          settleStarted(record, record.messageID);
          changed();
        } else if (
          result?.state === "queued" && result.messageID === record.messageID
        ) {
          admitQueue(record, result.delivery);
          void check(record);
        } else if (result?.state === "unconfirmed" || !record.messageID) {
          fail(record, {
            kind: "unconfirmed",
            reason: result?.state === "unconfirmed"
              ? result.reason
              : "The operation finished without an identifiable native message.",
          });
        } else {
          if (record.phase === "preparing") record.phase = "dispatching";
          if (result?.state === "accepted" || !tracked) attempt(record);
          if (record.entry || !transcript) {
            record.done.resolve({
              kind: "accepted",
              messageID: record.messageID,
            });
          }
          changed();
          void check(record);
        }
      } catch (cause) {
        if (cause === waitForIdle && current(record) && !record.withdrawal) {
          take(record);
          record.action = action;
          record.phase = "queued";
          record.done.resolve({
            kind: "accepted",
            messageID: record.messageID!,
          });
          changed();
          return;
        }
        record.exchangeFinished = true;
        if (resolved(record) && record.messageID) {
          record.done.resolve({
            kind: "committed",
            messageID: record.messageID,
          });
          return;
        }
        if (
          !current(record) || resolved(record) || terminal(record) ||
          record.withdrawal
        ) return;
        if (!record.forwarded) {
          transcript?.cancelSend?.(record.messageID!);
          fail(record, refusedSend(cause));
        } else {
          const failure = cause instanceof RequestFailure
            ? cause.failure
            : undefined;
          const definite = failure?.facts?.outcome === "rejected" ||
            failure?.code === "native.rejected";
          fail(record, {
            kind: "failed",
            certainty: definite ? "definite" : "uncertain",
            reason: failure?.facts?.reason ??
              (failure?.code === "session.busy"
                ? "Another turn started first. Your message was not sent."
                : definite
                ? "The message was not sent."
                : "The message could not be confirmed."),
            failure,
          });
        }
      } finally {
        if (!record.action) record.exchange.resolve();
        schedule();
      }
    })();
  };

  const withdrawOne = (
    record: Record,
    recall: boolean,
  ): Promise<Withdrawal> => {
    if (record.withdrawal) return record.withdrawal;
    const id = record.messageID!;
    const work = Promise.resolve().then(async (): Promise<Withdrawal> => {
      let state: WithdrawReceipt["state"] = "absent";
      if (!recall && record.forwarded) {
        if (!record.nativeWait) await record.exchange.promise;
        // A matching started receipt needs no native prompt row (e.g. shell).
        if (
          record.phase === "started" ||
          transcript?.projection.startedExact(id) ||
          (record.result?.state === "started" &&
            record.result.messageID === record.messageID)
        ) state = "started";
        else if (
          record.result?.state === "unconfirmed" ||
          !record.entry && !record.result || !input.withdraw
        ) state = "unconfirmed";
        else {
          try {
            state = (await input.withdraw(record.messageID!)).state;
          } catch {
            state = "unconfirmed";
          }
        }
      }
      let restored: boolean | void = undefined;
      const messageID = record.messageID!;
      if (!current(record)) return { messageID, state, custody: false };
      if (state === "withdrawn" || state === "absent") {
        record.action = undefined;
        record.phase = "withdrawn";
        disconnectObservation(record);
        clearNotice(record);
        input.notice?.(`${record.id}/recall`);
        const outcome = {
          kind: "withdrawn",
          messageID,
          native: state,
          ...(recall ? { recall: true as const } : {}),
        } as const;
        restored = record.custody?.outcome(outcome);
        record.done.resolve(outcome);
        transcript?.cancelSend?.(messageID, record.forwarded);
        records.delete(record.id);
        if (!recall && record.custody) {
          const recovery = record.custody.recovery?.();
          if (restored || recovery) {
            const finish = (run: () => void) => () => {
              run();
              input.notice?.(record.id);
            };
            input.notice?.(record.id, {
              kind: "info",
              text: restored
                ? "Stopped before it started. Your message is back in the composer."
                : "Stopped before it started. Draft kept separately.",
              action: recovery &&
                { label: "Recover draft", run: finish(recovery.run) },
              secondaryAction: recovery &&
                { label: "Discard draft", run: finish(recovery.discard) },
            });
          }
        }
      } else if (state === "started") {
        // A cancel racing promotion cannot restore input or stop this reply.
        settleStarted(record, messageID);
      } else {
        record.stopUnconfirmed = true;
        fail(record, {
          kind: "unconfirmed",
          stop: true,
          reason: "Couldn't confirm the stop; your message is kept.",
        });
      }
      record.withdrawal = undefined;
      changed();
      inspect();
      return {
        messageID,
        state,
        custody: !!record.custody,
        ...(restored ? { restored: true } : {}),
      };
    });
    record.withdrawal = work;
    changed();
    return work;
  };
  const receipt = (r: Record): DeliveryReceipt => ({
    id: r.id,
    messageID: r.messageID,
    entry: !!r.entry,
    phase: r.phase === "queued"
      ? "queued"
      : resolved(r)
      ? "admitted"
      : r.forwarded
      ? "accepted"
      : "submitted",
    feedback: feedback(r),
  });
  const install = (
    saved: SavedSend,
    custody?: SendCustody,
    action?: Action,
    queue?: QueueAdmission,
  ): Record => {
    const record = {
      ...saved,
      custody,
      action,
      queue,
      nativeWait: saved.forwarded && saved.phase === "queued",
      done: Promise.withResolvers<SendOutcome>(),
      exchange: Promise.withResolvers<void>(),
    };
    records.set(record.id, record);
    releaseReady ??= input.observeReady?.(inspect);
    if (record.entry) transcript?.send?.(record.entry);
    changed();
    return record;
  };
  function unstarted() {
    const result = new Map<
      string,
      SessionDelivery["state"]["unstarted"][number]
    >();
    for (const record of records.values()) {
      if (
        record.messageID && !terminal(record) && record.phase !== "started" &&
        !serverRows.has(record.messageID)
      ) {
        result.set(record.messageID, {
          id: record.id,
          messageID: record.messageID,
          stopping: !!record.withdrawal,
        });
      }
    }
    for (const row of serverRows.values()) {
      if (row.state === "queued" || row.state === "needs-consent") {
        result.set(row.messageID, {
          id: row.messageID,
          messageID: row.messageID,
          stopping: false,
        });
      }
    }
    return [...result.values()];
  }
  const owner: SessionDelivery = {
    get state() {
      void binding.state.revision;
      return {
        follow,
        receipts: [...records.values()].filter((r) => !terminal(r)).map(
          receipt,
        ),
        unstarted: unstarted(),
      };
    },
    subscribe: binding.subscribe,
    send(action, entry, messageID, custody, queue) {
      if (stopped) return Promise.resolve(refusedSend(undefined));
      const id = entry?.intent.key ?? randomID();
      try {
        bind();
      } catch (cause) {
        const outcome = refusedSend(cause);
        if (outcome.kind === "canceled") return Promise.resolve(outcome);
        notifyFailure(
          id,
          "refused-before-install",
          presentFailure(
            outcome.failure ?? {
              code: "send.refused",
              diagnosticID: id,
              retry: "none",
              facts: { actionLabel: "Sending prompt", reason: outcome.reason },
            },
            { surface: "notification" },
          ),
        );
        return Promise.resolve(outcome);
      }
      if (entry) {
        const previous = records.get(id);
        if (previous) return previous.done.promise;
        if (transcript?.projection.committed(entry.message.id)) {
          return Promise.resolve({
            kind: "committed",
            messageID: entry.message.id,
          });
        }
      }
      follow++;
      const record = install(
        {
          id,
          messageID: entry?.message.id ?? messageID,
          entry,
          phase: "preparing",
          forwarded: false,
          attempted: false,
          prompt: queue?.prompt,
          awaitingOutbox: queue?.server,
          mode: queue?.prompt.delivery === "steer" ? "steer" : undefined,
        },
        custody,
        action,
        queue,
      );
      if (
        queue && !queue.server && eligibility(record) === "wait" &&
        record.messageID
      ) {
        try {
          take(record);
          record.phase = "queued";
          record.done.resolve({
            kind: "accepted",
            messageID: record.messageID,
          });
          changed();
          schedule();
        } catch (cause) {
          record.action = undefined;
          transcript?.cancelSend?.(record.messageID);
          fail(record, refusedSend(cause));
        }
      } else launch(record);
      return record.done.promise;
    },
    presentation(messageID) {
      void binding.state.revision;
      const record = [...records.values()].find((r) =>
        r.messageID === messageID
      );
      const row = serverRows.get(messageID);
      const local = input.localRecord?.(messageID);
      if (local?.phase === "recalling") {
        return { phase: "queued", label: "Recalling", recalling: true };
      }
      if (!row && local?.phase === "not-sent") {
        const edit = function () {
          input.editPrompt?.(messageID);
        };
        const sendAgain = function () {
          void input.retryPrompt?.(messageID)?.then((outcome) => {
            if (outcome.kind === "refused" && outcome.failure) {
              input.reportOperation?.(operationFailure(outcome.failure));
            }
          });
        };
        return {
          phase: "failed",
          label: local.reason ? `Not sent: ${local.reason}` : "Not sent",
          consent: {
            text: local.reason ?? "This prompt did not reach the server",
            actions: [
              ...(!local.reason && input.retryPrompt
                ? [{ key: "send-again", label: "Send again", run: sendAgain }]
                : []),
              { key: "edit", label: "Edit", run: edit },
            ],
          },
        };
      }
      if (row && !record?.awaitingOutbox) {
        const recallable = row.state === "queued" ||
          row.notConfirmed;
        const action = function (run: (messageID: string) => Promise<unknown>) {
          return function runOutboxAction() {
            if (recalling.has(messageID) || serverRows.get(messageID) !== row) {
              return;
            }
            recalling.add(messageID);
            changed();
            void run(messageID).catch((cause) => {
              input.reportOperation?.(operationFailure(cause));
            }).finally(() => {
              recalling.delete(messageID);
              changed();
            });
          };
        };
        const boundary = row.consentBoundary;
        if (
          row.state === "needs-consent" && boundary && input.consentOutbox &&
          input.recallOutbox
        ) {
          const confirm = input.consentOutbox, edit = input.recallOutbox;
          const sendAnyway = function (id: string) {
            return confirm(id, boundary!);
          };
          return {
            phase: "queued",
            consent: {
              text: "Earlier conversation not saved",
              actions: recalling.has(messageID) ? [] : [
                {
                  key: "send-anyway",
                  label: "Send anyway",
                  run: action(sendAnyway),
                },
                { key: "edit", label: "Edit", run: action(edit) },
              ],
            },
          };
        }
        if (row.state === "rejected") {
          const recover = row.recoverDraft;
          return {
            phase: "failed",
            consent: {
              text: recover
                ? "Not sent"
                : `Not sent: ${row.reason ?? "Rejected before delivery"}`,
              actions: recalling.has(messageID) || !input.recallOutbox ? [] : [
                {
                  key: recover ? "recover-draft" : "edit",
                  label: recover ? "Recover draft" : "Edit",
                  run: action(input.recallOutbox),
                },
              ],
            },
          };
        }
        if (
          row.state === "uncertain" && row.checkable && input.checkSubmission
        ) {
          return {
            phase: "queued",
            consent: {
              text: "Checking whether this was sent",
              actions: recalling.has(messageID) ? [] : [{
                key: "check-send",
                label: "Check send",
                run: action(input.checkSubmission),
              }],
            },
          };
        }
        return {
          phase: "queued",
          label: row.state === "queued"
            ? "Queued"
            : row.state === "forwarding"
            ? row.intent === "steer" ? "Steering" : "Sending"
            : row.notConfirmed
            ? "Not confirmed"
            : "Checking whether this was sent",
          recalling: recalling.has(messageID),
          ...(recallable && input.recallOutbox
            ? { recall: action(input.recallOutbox) }
            : {}),
          ...(row.notConfirmed && input.retryOutbox
            ? { sendAgain: action(input.retryOutbox) }
            : {}),
        };
      }
      if (!record && local?.phase === "sending") {
        return { phase: "preparing", label: "Sending" };
      }
      if (!record || record.phase === "withdrawn") return;
      const failurePresentation = presentSendFailure(record);
      if (failurePresentation) return failurePresentation;
      const recallable = record.phase === "queued" && !record.forwarded &&
        !!record.custody;
      return {
        phase: record.phase,
        label: record.phase === "queued"
          ? !record.forwarded || record.mode !== "steer" ? "Queued" : "Steering"
          : record.phase === "preparing" || record.phase === "dispatching"
          ? "Sending"
          : record.phase === "failed"
          ? record.failure?.code === "session.busy"
            ? "Not sent: session busy"
            : "Not sent"
          : undefined,
        ...(recallable
          ? {
            recalling: !!record.withdrawal,
            recall: () => {
              if (
                current(record) && record.phase === "queued" &&
                !record.forwarded
              ) void withdrawOne(record, true);
            },
          }
          : {}),
      };
    },
    localPrompt,
    clearLocalPrompt,
    adoptOutboxItem,
    outbox(items, settled) {
      bind();
      const ids = new Set(items.map((item) => item.messageID));
      for (const id of serverRows.keys()) {
        if (ids.has(id)) continue;
        serverRows.delete(id);
        const terminal = settled?.find((row) => row.messageID === id)?.state;
        const record = [...records.values()].find((record) =>
          record.messageID === id
        );
        if (
          !record?.awaitingOutbox &&
          terminal === "recalled"
        ) {
          if (record && !transcript?.projection.committed(id)) {
            records.delete(record.id);
          }
          transcript?.cancelSend?.(id);
        } else if (!record && terminal !== "forwarded") {
          transcript?.cancelSend?.(id);
        }
      }
      for (const item of items) projectOutboxItem(item);
      changed();
    },
    checkSend(messageID) {
      const record = [...records.values()].find((r) =>
        r.messageID === messageID
      );
      return record ? checkExact(record) : Promise.resolve();
    },
    ownsFailure(diagnosticID) {
      void binding.state.revision;
      return [...records.values()].some((record) =>
        record.failure?.diagnosticID === diagnosticID
      );
    },
    submitted(messageID) {
      return [...records.values()].some((record) =>
        record.messageID === messageID && !!record.entry
      );
    },
    restore(saved, result, custody, action, queue) {
      bind();
      const existing = records.get(saved.id) ??
        (saved.messageID
          ? [...records.values()].find((record) =>
            record.messageID === saved.messageID
          )
          : undefined);
      if (existing) return existing.done.promise;
      const record = install(saved, custody, undefined, queue);
      record.taken = !!custody;
      if (action && queue && !saved.forwarded) {
        const resume = (missing: boolean) => {
          if (
            !current(record) || resolved(record) || terminal(record) ||
            record.withdrawal
          ) return;
          if (missing) {
            interruptedBeforeDispatch(record, "The session is unavailable.");
          } else {
            record.action = action;
            schedule();
          }
        };
        if (queue.ready() === "unavailable") resume(true);
        else if (queue.missingOnRestore) {
          void queue.missingOnRestore().then(resume, () => resume(false));
        } else resume(false);
      } else if (!saved.forwarded) {
        interruptedBeforeDispatch(
          record,
          "The page reloaded before this message was sent.",
        );
      } else if (saved.failure?.code === absentFailure) {
        record.exchange.resolve();
        record.done.resolve({
          kind: "failed",
          certainty: "definite",
          verifiedAbsent: true,
          reason: saved.failure.facts?.reason ?? "Not sent",
          failure: saved.failure,
        });
        publishFailure(record);
      } else {
        if (result) {
          record.action = () => result;
          launch(record);
        } else record.exchange.resolve();
        if (saved.failure) publishFailure(record);
        if (saved.attempted && saved.phase === "dispatching") {
          record.attempted = false;
          attempt(record);
        }
        void check(record);
      }
      return record.done.promise;
    },
    resume(saved, result, custody) {
      const entry = "message" in saved ? saved : undefined;
      owner.restore(
        {
          id: entry?.intent.key ?? randomID(),
          entry,
          messageID: "message" in saved ? saved.message.id : saved.messageID,
          phase: "dispatching",
          forwarded: entry?.dispatched !== false,
          attempted: entry?.dispatched !== false,
          intent: entry?.intent,
        },
        result,
        custody,
      );
    },
    snapshot: () =>
      [...records.values()].flatMap((r) =>
        // Keep the explicit-recovery record with its legacy draft capture.
        r.phase === "started" ||
          terminal(r) && r.failure?.code !== absentFailure ||
          r.forwarded && serverRows.has(r.messageID ?? "")
          ? []
          : [{
            id: r.id,
            messageID: r.messageID,
            entry: r.entry,
            prompt: r.prompt,
            awaitingOutbox: r.awaitingOutbox,
            forwarded: r.forwarded,
            attempted: r.attempted,
            phase: r.phase,
            mode: r.mode,
            intent: r.intent,
            failure: r.failure,
            ...(r.dismissedFailure
              ? { dismissedFailure: r.dismissedFailure }
              : {}),
          }]
      ),
    presented() {
      bind();
    },
    async reload() {
      follow++;
      changed();
      bind();
      await transcript?.refetch();
      inspect();
    },
    withdraw() {
      bind();
      return Promise.all(
        [...records.values()].filter((r) =>
          r.messageID && !r.awaitingOutbox && !serverRows.has(r.messageID) &&
          !terminal(r) && r.phase !== "started"
        ).map((r) => withdrawOne(r, false)),
      );
    },
    stop() {
      stopped = true;
      releaseTranscript?.();
      releaseReady?.();
      for (const record of records.values()) {
        disconnectObservation(record);
        record.exchange.resolve();
        record.done.resolve({
          kind: "unconfirmed",
          reason: "The submission owner stopped.",
        });
      }
      records.clear();
    },
  };
  return owner;
}
