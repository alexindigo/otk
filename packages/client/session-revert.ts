// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  compareMessages,
  type Message,
  type PublicFailure,
  randomID,
  type RevertInfo,
} from "@otk/protocol";
import {
  errorFeedback,
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
  placeFailure,
} from "./failure-features.ts";
import { type Feedback, RequestFailure } from "./failures.ts";
import type { SessionActivityState } from "./entity-state.ts";
import type { SessionActions } from "./session-actions.ts";
import {
  type ClientSession,
  sameSessionIdentity,
  type Selection,
} from "./session.ts";
import type { ContentState } from "./reduce.ts";
import type { TranscriptOwner } from "./transcript.ts";
import { createState, type StateFactory } from "./state.ts";
import type { Drafts } from "./drafts.ts";
import { historyDraft } from "./prompt-history.ts";
import {
  type BranchHistory,
  type BranchHistoryState,
  savedBranchMatches,
} from "./branch-history.ts";

export interface RevertStrip {
  boundaryID: string;
  messageIDs: string[];
  preview: string;
  files: RevertInfo["files"];
}
type RevertIntent = "revert" | "code" | "restore" | "undo" | "redo";
export type RevertPhase =
  | "idle"
  | "confirming"
  | "staging"
  | "staged"
  | "saving"
  | "saved"
  | "failed"
  | "restoring";
interface RevertRecord {
  record: RevertInfo;
  phase: "staged" | "saving" | "saved" | "failed";
  messages?: Message[];
  dismissed?: boolean;
  copyRemoved?: boolean;
  error?: FailureValue;
  failure?: PublicFailure;
}
export interface SessionRevertState {
  target?: Selection;
  phase?: RevertPhase;
  record?: RevertInfo;
  messages?: Message[];
  confirmation?: { kind: "revert" | "code" | "undo"; messageID: string };
  dismissed?: boolean;
  /** Explicit archive deletion keeps native staging, without recreating the copy. */
  copyRemoved?: boolean;
  pending?: RevertIntent;
  error?: FailureValue;
  key?: string;
  failure?: PublicFailure;
  retryMutation?(): Promise<void>;
  /** The staged record's own status and messages, even during another intent. */
  recordState?: Readonly<RevertRecord>;
}
interface RevertOperation {
  phase: "confirming" | "staging" | "restoring" | "failed";
  confirmation?: SessionRevertState["confirmation"];
  preview?: Message[];
  pending?: RevertIntent;
  error?: FailureValue;
  key?: string;
  failure?: PublicFailure;
  retryMutation?(): Promise<void>;
}
interface RevertFlow {
  intent?: RevertOperation;
  staged?: RevertRecord;
}
// A post-Restore archival failure belongs to the retired stage, even when
// another client stages the same message boundary before capture finishes.
const ownsStageRecovery = (
  record: RevertInfo | undefined,
  recovery: BranchHistoryState["recovery"],
) =>
  !!recovery && !recovery.restored &&
  recovery.boundaryID === record?.boundaryID;

/** One projection for the rollback owner and its borrowed request feedback. */
export function revertPresentation(
  state: SessionRevertState,
  feedback?: Feedback,
  history?: BranchHistoryState,
): {
  state: SessionRevertState;
  recordState: SessionRevertState;
  confirmationMessageID?: string;
  recordFailure?: Feedback;
  recordStatus?: string;
  branchFeedback?: Feedback;
  permanenceFeedback?: Feedback;
  recordRecovery: boolean;
  noticeRecovery: boolean;
  feedback?: Feedback;
} {
  const staged = state.recordState;
  const recordState: SessionRevertState = !staged
    ? state
    : state.pending
    ? { ...staged, phase: state.phase, pending: state.pending }
    : state.retryMutation && !state.confirmation
    ? { ...staged, retryMutation: state.retryMutation }
    : staged;
  const confirmationMessageID = state.phase === "confirming" ||
      state.phase === "failed" &&
        state.confirmation?.messageID !== state.record?.boundaryID
    ? state.confirmation?.messageID
    : undefined;
  const branch = errorFeedback(history?.error);
  const ownsRecord = !!recordState.record && !recordState.dismissed;
  const copyRecovery = history?.recovery;
  const recordRecovery = ownsRecord &&
    ownsStageRecovery(recordState.record, copyRecovery);
  const failure = (recordRecovery ? branch : undefined) ??
    (confirmationMessageID ? undefined : errorFeedback(state.error)) ??
    errorFeedback(recordState.error);
  const recordFailure = ownsRecord && failure?.failure
    ? placeFailure(failure.failure.value, {
      surface: "record",
      view: failure.failure.value.facts?.target,
    })
    : undefined;
  const permanence = history?.permanence;
  const permanenceFeedback = errorFeedback(permanence?.error);
  const recordOwnsBranch = !!recordFailure &&
    recordFailure.diagnosticID === branch?.diagnosticID;
  const recordOwnsCause = !!recordFailure &&
    recordFailure.diagnosticID === permanence?.causeID;
  const branchFeedback = !recordOwnsBranch &&
      (!permanence || !branch?.diagnosticID ||
        branch.diagnosticID !== permanence.causeID)
    ? branch
    : undefined;
  const sameRequest = feedback?.identity && state.key === feedback.identity;
  const sameFailure = feedback?.diagnosticID &&
    state.failure?.diagnosticID === feedback.diagnosticID;
  const sameBranchFailure = branch?.diagnosticID &&
    feedback?.diagnosticID === branch.diagnosticID;
  const ownsPending = sameRequest && state.pending &&
    feedback?.kind === "pending" && !feedback.failure;
  return {
    state,
    recordState,
    confirmationMessageID,
    recordFailure,
    recordStatus: recordFailure &&
        (recordRecovery ||
          recordFailure.failure?.value.code.startsWith("branch-history.")) &&
        recordState.phase === "failed"
      ? "Copy not saved"
      : recordFailure?.failure?.heading,
    branchFeedback,
    permanenceFeedback: recordOwnsCause && permanenceFeedback?.failure
      ? placeFailure({
        ...permanenceFeedback.failure.value,
        facts: {
          ...permanenceFeedback.failure.value.facts,
          reason: "The replacement was not sent.",
          details: undefined,
        },
      }, {
        surface: "feedback",
        view: permanenceFeedback.failure.value.facts?.target,
      })
      : permanenceFeedback,
    recordRecovery: !!recordRecovery,
    noticeRecovery: !!copyRecovery && !recordRecovery && !permanence,
    feedback: ownsPending || sameRequest || sameFailure || sameBranchFailure
      ? undefined
      : feedback,
  };
}
export interface SessionRevert {
  readonly state: SessionRevertState;
  matches(target: Selection): boolean;
  ready(target: Selection): Promise<void> | undefined;
  revertTo(messageID: string, code?: boolean): Promise<void>;
  confirm(): Promise<void>;
  cancel(): void;
  retry(): Promise<void>;
  dismiss(): void;
  restore(): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  hasPrompt(): boolean;
  strip(content: ContentState): RevertStrip | undefined;
  dispose(): void;
}
/** One selected-session operation lifetime; server content is never optimistic. */
export function createSessionRevert(options: {
  reportOperation?: OperationReportPort;
  session:
    & Pick<ClientSession, "state" | "subscribe">
    & {
      transcripts?: {
        get(target: Selection): Pick<TranscriptOwner, "ensure"> | undefined;
      };
    };
  actions:
    & Pick<SessionActions, "revert" | "restore" | "abort">
    & Partial<Pick<SessionActions, "group">>;
  drafts: Drafts;
  branchHistory?:
    & Pick<BranchHistory, "prepare" | "state">
    & Partial<
      Pick<
        BranchHistory,
        | "subscribe"
        | "stageEnded"
        | "committed"
        | "preservationWarning"
        | "retryCopy"
        | "hydrateRollback"
        | "fail"
        | "ownsFailure"
      >
    >;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  server?(target: Selection): string;
  status: {
    working(target: Selection): boolean;
    activity?(target: Selection): Pick<SessionActivityState, "blocksRevert">;
    subscribe(listener: () => void): () => void;
  };
  factory?: StateFactory;
}): SessionRevert {
  const identity = (target?: Selection) =>
    target ? `${target.sidecarId}/${target.sessionID}` : "";
  let publishedTarget: Selection | undefined;
  let key = "", generation = 0, pending = false, alive = true;
  const store = (options.factory ?? createState)<SessionRevertState>({
    phase: "idle",
  });
  const flows = new Map<string, RevertFlow>();
  let observedCommit: import("@otk/protocol").RevertCommit | undefined;
  let closedStage = false;
  let operation: AbortController | undefined;
  let previewRead: AbortController | undefined;
  const settlements = new Map<string, Promise<void>>();
  const flowAt = (targetKey: string) => {
    let value = flows.get(targetKey);
    if (!value) flows.set(targetKey, value = {});
    return value;
  };
  const flow = () => flowAt(key);
  const publish = () =>
    store.update((state) => {
      for (const field of Object.keys(state)) {
        Reflect.deleteProperty(state, field);
      }
      const { staged, intent } = flow();
      const recordState = staged && { ...staged };
      Object.assign(state, recordState, {
        recordState,
        target: publishedTarget,
      });
      state.phase = recordState?.phase ?? "idle";
      if (!intent) return;
      const { preview, ...operation } = intent;
      // Publish the intent first for the flat compatibility view. Absent
      // intent feedback must not fall through to record feedback.
      const phase = !intent.pending
        ? intent.phase
        : intent.pending === "restore" || intent.pending === "redo"
        ? "restoring"
        : "staging";
      Object.assign(state, operation, {
        error: intent.error,
        failure: intent.failure,
        messages: !intent.pending || !recordState
          ? preview ?? recordState?.messages
          : recordState.messages,
        phase,
      });
    });
  const setIntent = (intent?: RevertOperation) => {
    flow().intent = intent;
    publish();
  };
  const updateRecord = (
    targetKey: string,
    staged: RevertRecord,
    change: (state: RevertRecord) => void,
  ) => {
    if (flows.get(targetKey)?.staged !== staged) return;
    change(staged);
    if (targetKey === key) publish();
  };
  const dismissalKey = (target: Selection, boundaryID: string) =>
    "otk.revert-dismiss.v1/" +
    encodeURIComponent(
      JSON.stringify([
        options.server?.(target) ?? target.sidecarId,
        target.sessionID,
        boundaryID,
      ]),
    );
  const dismissed = (target: Selection, boundaryID: string) => {
    try {
      return options.storage?.getItem(dismissalKey(target, boundaryID)) ===
        "true";
    } catch {
      return false;
    }
  };
  const matchingStage = (stage: RevertRecord | undefined, record: RevertInfo) =>
    stage?.record.boundaryID === record.boundaryID &&
    stage.record.messageIDs.length === record.messageIDs.length &&
    stage.record.messageIDs.every((id, i) => id === record.messageIDs[i]);
  const setStage = (
    target: Selection,
    record: RevertInfo,
    messages: Message[],
  ) => {
    const previous = flow().staged;
    if (previous && matchingStage(previous, record)) {
      previous.record = record;
      if (previous.phase !== "saved" && messages.length) {
        previous.messages = messages;
      }
      publish();
      return;
    }
    flow().staged = {
      record,
      messages,
      phase: "staged",
      dismissed: dismissed(target, record.boundaryID),
    };
    publish();
  };
  const retirePreview = () => {
    previewRead?.abort();
    previewRead = undefined;
  };
  const reset = () => {
    retirePreview();
    generation++;
    operation?.abort();
    operation = undefined;
    pending = false;
    setIntent();
  };
  const captures = new Set<RevertRecord>();
  const historyFor = (target = options.session.state.selection) => {
    const state = options.branchHistory?.state;
    if (
      state?.target &&
      (state.target.sidecarId !== target?.sidecarId ||
        state.target.sessionID !== target?.sessionID)
    ) return;
    return state;
  };
  const savedCopy = (
    record: RevertInfo,
    history: BranchHistoryState | undefined,
  ) => {
    const copy = history?.branches.find((branch) =>
      savedBranchMatches(branch, record)
    );
    if (!copy) return;
    // A manifest proves preservation, but only a fully hydrated boundary
    // can replace the staged bodies in the record or the next review.
    const bodies = new Map(
      copy.messages.map((message) => [message.id, message]),
    );
    const messages = record.messageIDs.every((id) => bodies.has(id))
      ? record.messageIDs.map((id) => bodies.get(id)!)
      : undefined;
    return { id: copy.id, messages };
  };
  const applyCopy = (state: RevertRecord, messages: Message[] | undefined) => {
    state.phase = "saved";
    state.copyRemoved = undefined;
    state.error = undefined;
    state.failure = undefined;
    if (!messages) return;
    if (
      state.messages?.length !== messages.length ||
      messages.some((message, i) => message !== state.messages?.[i])
    ) state.messages = messages;
  };
  const save = (target: Selection, staged: RevertRecord) => {
    const capturedKey = `${target.sidecarId}/${target.sessionID}`;
    const history = options.branchHistory;
    if (captures.has(staged) || !history || history.preservationWarning?.()) {
      return;
    }
    const { record } = staged;
    captures.add(staged);
    updateRecord(capturedKey, staged, (state) => {
      state.phase = "saving";
      state.copyRemoved = undefined;
      state.error = undefined;
      state.failure = undefined;
    });
    void Promise.resolve().then(() =>
      history.prepare(target, record.boundaryID, record)
    ).then(async () => {
      const copy = savedCopy(record, historyFor(target));
      if (
        copy && key === capturedKey &&
        flow().staged === staged &&
        !staged.messages?.some((message) => message.id === record.boundaryID)
      ) {
        try {
          await options.branchHistory?.hydrateRollback?.(target, copy.id);
        } catch (cause) {
          options.branchHistory?.fail?.(cause);
        }
      }
      updateRecord(capturedKey, staged, (state) => {
        if (state.copyRemoved) return;
        const history = historyFor(target);
        if (key !== capturedKey || !history) {
          state.phase = "staged";
          return;
        }
        const copy = savedCopy(record, history);
        if (copy) applyCopy(state, copy.messages);
        else {
          state.phase = "failed";
          state.error = failureValue(
            new RequestFailure({
              code: "branch-history.missing",
              retry: "new-intent",
              diagnosticID: randomID(),
              facts: {
                actionLabel: "Saving the earlier conversation",
                target,
                reason: "The earlier conversation has not been saved.",
                recovery: "Retry, or Keep without a saved copy.",
              },
            }),
          );
        }
      });
    }, (cause) => {
      updateRecord(capturedKey, staged, (state) => {
        if (state.copyRemoved || state.phase === "saved") return;
        state.phase = "failed";
        state.error = failureValue(cause);
        if (state.error && !options.branchHistory?.ownsFailure?.(cause)) {
          options.reportOperation?.(
            operationFailure(state.error, { facts: { target } }),
          );
        }
        state.failure = cause instanceof RequestFailure
          ? cause.failure
          : undefined;
      });
    }).finally(() => {
      captures.delete(staged);
    });
  };
  const observeCopy = (target: Selection, staged: RevertRecord) => {
    const { record } = staged;
    const history = historyFor(target);
    if (!history) return;
    const copy = savedCopy(record, history);
    if (copy) {
      updateRecord(key, staged, (state) => applyCopy(state, copy.messages));
    } else if (ownsStageRecovery(record, history.recovery)) {
      updateRecord(key, staged, (state) => {
        state.phase = history.pending ? "saving" : "failed";
        state.error = history.error;
        state.failure = errorFeedback(history.error)?.failure?.value;
      });
    } else if (
      staged.phase === "saved" ||
      staged.failure?.code.startsWith("branch-history.") && !history.error
    ) {
      updateRecord(key, staged, (state) => {
        state.phase = "staged";
        state.copyRemoved = true;
        state.error = undefined;
        state.failure = undefined;
      });
    } else if (
      !pending && staged.phase === "staged" && !staged.copyRemoved &&
      options.session.state.continuity === "ready" &&
      !options.session.state.loading
    ) {
      save({ ...target }, staged);
    }
  };
  const observe = () => {
    const target = options.session.state.selection;
    const next = identity(target);
    if (next !== key) {
      reset();
      key = next;
      publishedTarget = target && {
        sidecarId: target.sidecarId,
        sessionID: target.sessionID,
      };
      observedCommit = undefined;
      closedStage = false;
      publish();
    }
    if (!alive) return;
    if (!target) return;
    const { revert: record, revertCommitted: fact } =
      options.session.state.content;
    if (
      fact && (fact.boundaryID !== observedCommit?.boundaryID ||
        fact.at !== observedCommit?.at)
    ) {
      observedCommit = fact;
      options.branchHistory?.committed?.(target, fact.boundaryID, fact.at);
    }
    if (pending) {
      // Do not adopt a different native record until the mutation's own
      // reconciliation. The still-current record can receive copy updates.
      const staged = flow().staged;
      if (record && staged && matchingStage(staged, record)) {
        observeCopy(target, staged);
      }
      return;
    }
    if (!record) {
      if (
        options.session.state.continuity === "ready" &&
        !options.session.state.loading
      ) {
        if (flow().staged) {
          flow().staged = undefined;
          publish();
        }
        if (
          !closedStage &&
          historyFor(target)?.branches.some((branch) => branch.pending)
        ) {
          closedStage = true;
          options.branchHistory?.stageEnded?.(target);
        }
      }
      return;
    }
    closedStage = false;
    if (!matchingStage(flow().staged, record)) {
      setStage(
        target,
        record,
        options.session.state.content.messages.filter((m) =>
          record.messageIDs.includes(m.id)
        ),
      );
    }
    const staged = flow().staged;
    if (staged) observeCopy(target, staged);
  };
  const release = options.session.subscribe(observe);
  const releaseHistory = options.branchHistory?.subscribe?.(observe);
  const candidates = () => {
    const staged = flow().staged;
    const retained = staged
      ? savedCopy(staged.record, historyFor())?.messages ?? staged.messages ??
        []
      : [];
    return [
      ...new Map(
        [...options.session.state.content.messages, ...retained].map((
          m,
        ) => [m.id, m]),
      ).values(),
    ].sort(compareMessages);
  };
  const preview = (messageID: string) => {
    const messages = candidates();
    const at = messages.findIndex((message) => message.id === messageID);
    return at < 0 ? undefined : messages.slice(at);
  };
  const cancelConfirmation = () => {
    retirePreview();
    if (!flow().intent?.confirmation) return;
    setIntent();
    observe();
  };
  const waitFor = (
    ready: () => boolean,
    subscribe: (listener: () => void) => () => void,
    signal: AbortSignal,
  ): Promise<void> => {
    signal.throwIfAborted();
    if (ready()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        stop();
        signal.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => finish(signal.reason);
      const check = () => {
        if (ready()) finish();
      };
      const stop = subscribe(check);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      else check();
    });
  };
  const run = async (kind: RevertIntent, messageID?: string) => {
    observe();
    const target = options.session.state.selection;
    if (!alive || !target || pending) return;
    if (kind === "undo" && !messageID) {
      messageID = options.session.state.latestPrompt?.id;
    }
    if (
      (kind === "undo" || kind === "revert" || kind === "code") && !messageID
    ) return;
    retirePreview();
    const captured = { ...target }, current = generation;
    const group = options.actions.group?.(captured);
    const interrupt = group?.options("interrupt", captured.sessionID);
    const change = group?.options("boundary", captured.sessionID);
    const blocksRevert = (item: Selection) =>
      options.status.activity
        ? options.status.activity(item).blocksRevert
        : options.status.working(item);
    const stopping = kind === "undo" && blocksRevert(captured);
    const previousBoundary = options.session.state.content.revert?.boundaryID;
    const previousEpoch = options.session.state.clock?.epoch;
    const active = () => {
      observe();
      return alive && generation === current;
    };
    const draftKey = key;
    const settled = Promise.withResolvers<void>();
    settlements.set(draftKey, settled.promise);
    const transaction = kind === "undo" || kind === "revert" || kind === "code"
      ? options.drafts.reverts.capture(draftKey, previousBoundary)
      : undefined;
    const restoreDraft = options.drafts.reverts.restorer(
      draftKey,
      previousBoundary,
    );
    const controller = operation = new AbortController();
    let nativeCleared = false;
    const confirmed = kind === "restore" || kind === "redo"
      ? undefined
      : flow().intent;
    let intent: RevertOperation = {
      confirmation: confirmed?.confirmation,
      preview: confirmed?.preview,
      pending: kind,
      phase: kind === "restore" || kind === "redo" ? "restoring" : "staging",
      key: (stopping ? interrupt : change)?.intent?.key,
    };
    pending = true;
    setIntent(intent);
    try {
      if (stopping) {
        await options.actions.abort(captured, interrupt);
        if (!active()) return;
        await waitFor(
          () => !blocksRevert(captured),
          options.status.subscribe,
          controller.signal,
        );
      }
      if (!active()) return;
      intent = { ...intent, key: change?.intent?.key };
      setIntent(intent);
      const result = kind === "revert" || kind === "undo" || kind === "code"
        ? await options.actions.revert(
          captured,
          messageID!,
          change,
          kind === "code",
        )
        : await options.actions.restore(captured, change);
      if (result.revert) transaction?.staged(result.revert.boundaryID);
      nativeCleared = (kind === "restore" || kind === "redo") && !result.revert;
      if (!active()) return;
      if (result.revert) {
        const kept = [...intent.preview ?? [], ...candidates()];
        const visible = new Map(kept.map((message) => [message.id, message]));
        setStage(
          captured,
          result.revert,
          result.revert.messageIDs.flatMap((id) => {
            const message = visible.get(id);
            return message ? [message] : [];
          }),
        );
      }
      // RPC completion admits the mutation. The selected transcript remains
      // authoritative, including a resync that is still reading its messages.
      const boundary = result.revert?.boundaryID;
      await waitFor(
        () => {
          const state = options.session.state;
          if (
            state.loading || state.continuity !== "ready" ||
            state.content.revert?.boundaryID !== boundary
          ) return false;
          if (
            boundary === previousBoundary && kind !== "code" &&
            JSON.stringify(state.content.revert?.files) ===
              JSON.stringify(result.revert?.files)
          ) return true;
          if (!state.clock || state.clock.epoch === previousEpoch) return false;
          return true;
        },
        (listener) => options.session.subscribe(listener),
        controller.signal,
      );
      if (!active()) return;
      const entry = result.revert?.prompt;
      if (transaction && entry) {
        transaction!.recall(historyDraft(entry));
      }
    } catch (error) {
      observe();
      if (alive && generation === current) {
        const failure = failureValue(error);
        const retryMutation = () => {
          if (!active() || flow().intent?.retryMutation !== retryMutation) {
            return Promise.resolve();
          }
          return run(kind, messageID);
        };
        intent = {
          ...intent,
          phase: "failed",
          error: failure,
          failure: error instanceof RequestFailure ? error.failure : undefined,
          retryMutation,
        };
        if (failure) {
          options.reportOperation?.(operationFailure(failure, {
            facts: { actionLabel: "Reverting conversation", target },
          }));
        }
      }
    } finally {
      // Confirmed mutation settlement outlives the selected view's publication
      // wait. The captured restorer fences newer edits and replacement revisions.
      if (nativeCleared) restoreDraft();
      observe();
      if (alive && generation === current) {
        pending = false;
        operation = undefined;
        setIntent(
          intent.phase === "failed"
            ? { ...intent, pending: undefined }
            : undefined,
        );
        observe();
      }
      if (settlements.get(draftKey) === settled.promise) {
        settlements.delete(draftKey);
      }
      settled.resolve();
    }
  };
  const request = async (
    kind: "revert" | "code" | "undo",
    messageID?: string,
  ) => {
    observe();
    if (!alive || pending || !options.session.state.selection || !messageID) {
      return;
    }
    const target = { ...options.session.state.selection };
    cancelConfirmation();
    const read = previewRead = new AbortController();
    const transcript = options.session.transcripts?.get(target);
    try {
      let messages = preview(messageID);
      if (!messages && transcript) {
        await transcript.ensure(messageID, read.signal);
        if (read.signal.aborted) return;
        messages = preview(messageID);
      }
      if (!messages) return;
      setIntent({
        phase: "confirming",
        confirmation: { kind, messageID },
        preview: parseJson(JSON.stringify(messages)),
      });
    } catch (error) {
      if (!read.signal.aborted) throw error;
    } finally {
      if (previewRead === read) previewRead = undefined;
    }
  };
  observe();
  return {
    state: store.state,
    ready: (target) =>
      settlements.get(`${target.sidecarId}/${target.sessionID}`),
    matches: (target) =>
      sameSessionIdentity(store.state.target, target) &&
      sameSessionIdentity(options.session.state.selection, target),
    revertTo: (id, code) => request(code ? "code" : "revert", id),
    async confirm() {
      const intent = flow().intent;
      if (!intent?.confirmation || pending) return;
      const { confirmation } = intent;
      const current = preview(confirmation.messageID);
      if (!current) {
        cancelConfirmation();
        return;
      }
      if (
        JSON.stringify(current.map((m) => m.id)) !==
          JSON.stringify(intent.preview?.map((m) => m.id))
      ) {
        setIntent({
          phase: "confirming",
          confirmation,
          preview: parseJson(JSON.stringify(current)),
        });
        return;
      }
      await run(confirmation.kind, confirmation.messageID);
    },
    cancel() {
      if (!pending) cancelConfirmation();
    },
    retry() {
      return store.state.retryMutation?.() ?? Promise.resolve();
    },
    dismiss() {
      const target = options.session.state.selection, staged = flow().staged;
      if (!target || !staged) return;
      const { record } = staged, targetKey = key;
      updateRecord(targetKey, staged, (state) => {
        state.dismissed = true;
      });
      try {
        options.storage?.setItem(
          dismissalKey(target, record.boundaryID),
          "true",
        );
      } catch {
        updateRecord(targetKey, staged, (state) => {
          state.error = failureValue(
            new RequestFailure({
              code: "revert.dismiss-storage",
              retry: "new-intent",
              diagnosticID: randomID(),
              facts: {
                actionLabel: "Saving the revert display choice",
                target: {
                  sidecarId: target.sidecarId,
                  sessionID: target.sessionID,
                },
                reason: "This browser could not save the dismissal.",
                recovery:
                  "Restore browser storage access, then dismiss it again to keep the choice after reload.",
              },
            }),
          );
        });
      }
    },
    restore: () => run("restore"),
    undo: () => request("undo", options.session.state.latestPrompt?.id),
    redo: () => run("redo"),
    hasPrompt: () => !!options.session.state.latestPrompt,
    strip(content) {
      const revert = content.revert;
      if (!revert) return;
      return {
        boundaryID: revert.boundaryID,
        messageIDs: revert.messageIDs,
        preview: revert.prompt?.input.split("\n")[0] ?? revert.boundaryID,
        files: revert.files,
      };
    },
    dispose() {
      alive = false;
      release();
      releaseHistory?.();
      reset();
    },
  };
}
