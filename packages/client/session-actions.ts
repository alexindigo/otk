// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ComposerInput,
  ContentSession,
  IndexEntry,
  ModelRef,
  OutboxInput,
  OutboxPrompt,
  PermissionReply,
  PromptDelivery,
  PromptPart,
  RequestOrigin,
  SessionQueueResumeResult,
  StorageReconcileState,
} from "@otk/protocol";
import { ledgerInputParts, ledgerKind } from "@otk/protocol";
import {
  entityKey,
  isAssignedTaskRoot,
  isDiscoveredRoot,
  randomID,
} from "@otk/protocol";
import { sessionEvidence, sessionRunning } from "./entity-state.ts";
import type { ComposerMode, SessionActivity } from "./primary-action.ts";
import type { CommandAvailability } from "./commands.ts";
import type { CurrentClient } from "./current.ts";
import { liveSessionInfo, sessionKey } from "./index.ts";
import type { PromptChoices } from "./prompt-selection.ts";
import type { ServerResources } from "./server-resources.ts";
import type { ClientSession, Selection } from "./session.ts";
import { createSessionWrites, type SessionWrite } from "./session-writes.ts";
import { operationFailure } from "./failure-features.ts";
import {
  createSessionSubmission,
  type SessionSubmission,
} from "./session-submission.ts";
import { familySelection, sessionFamily } from "./session-tree.ts";
import { IntentGroup, type RequestOptions } from "./requests.ts";
import type { InboxRpc } from "./inbox.ts";
import {
  prepareAttachments,
  validateAttachmentBatch,
} from "./attachment-batches.ts";
import type { BranchHistory } from "./branch-history.ts";
import { createState, type StateFactory } from "./state.ts";
import {
  type Draft,
  type Drafts,
  type DraftSendCapture,
  recalledInputDraft,
  recalledPromptDraft,
} from "./drafts.ts";
import { serialize } from "./draft-content.ts";
import {
  cancelableSendingPrompt,
  type createPromptRecords,
  heldSendRequest,
  type LocalPromptRecord,
  type PromptRecord,
  promptTargetFromKey,
  type RecallVerdict,
  sealedEnvelope,
} from "./prompt-record.ts";
import {
  heldSendEvidence,
  refusedSend,
  retryDelay,
  sendFailure,
  type SendOutcome,
} from "./send-outcome.ts";
import { afterDelay } from "./clock.ts";
import { RequestFailure } from "./failures.ts";
import {
  createPromptLedgerView,
  type PromptLedgerView,
} from "./prompt-ledger-view.ts";

export interface DeliveryComposerInput {
  readonly editable: boolean;
  readonly normal: boolean;
  readonly primary: { mode: ComposerMode; available: boolean; reason?: string };
}
export interface DeliveryVerdict {
  readonly target: Pick<Selection, "sidecarId" | "sessionID">;
  readonly queueHint?: string;
  readonly steer: CommandAvailability & {
    readonly visible: boolean;
    readonly label: string;
    readonly tooltip: string;
  };
}

export type { ComposerInput } from "@otk/protocol";
export type StopMode = "interrupt" | "recall-first";

/** Local cancellation needs positive proof that this tab never dispatched it.
 * A sealed envelope alone cannot distinguish an offline send from another tab. */
export function canCancelLocalSending(
  row: PromptRecord | undefined,
  localUnsent: boolean,
  dispatched: boolean,
): boolean {
  return localUnsent && !dispatched && cancelableSendingPrompt(row);
}

export function shouldInterruptAfterRecallFirst(input: {
  recalledCount: number;
  running: boolean;
  hadServerUnstarted: boolean;
}): boolean {
  return input.recalledCount === 0 &&
    (input.running || input.hadServerUnstarted);
}

/** Release browser admission custody on cancellation; its fenced continuation
 * still owns and settles the underlying attachment/preparation work. */
export function cancellableAdmission<T>(
  admission: Promise<T>,
  signal: AbortSignal,
  canCancel: () => boolean = () => true,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    function cleanup(): void {
      signal.removeEventListener("abort", cancel);
    }
    function cancel(): void {
      cleanup();
      if (canCancel()) reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
    admission.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (cause) => {
        cleanup();
        reject(cause);
      },
    );
    if (signal.aborted) cancel();
  });
}

export interface SessionActions {
  /** The session's Prompt Ledger projection: every composer send's bubble. */
  ledger(target: Selection): PromptLedgerView;
  projectRestoredPrompt(target: Selection, record: LocalPromptRecord): void;
  restorePrompt(
    target: Selection,
    record: LocalPromptRecord,
    evidence?: StorageReconcileState,
  ): Promise<void>;
  dispose(): void;
  stop(target?: Selection, mode?: StopMode): Promise<void>;
  activity(target?: Selection): SessionActivity;
  rpc(target: Selection): InboxRpc["call"];
  eligibility(
    target: Selection,
  ): { live: boolean; close: boolean };
  removeFromTask(target: Selection): Promise<void>;
  taskEdit(
    target: Selection,
  ): { kind: "add" } | { kind: "move"; taskID: string } | undefined;
  key(): string;
  selectedEntry(): IndexEntry | undefined;
  info(): ContentSession | undefined;
  directory(target: Selection): Promise<string>;
  act<T>(
    target: Selection,
    action: () => Promise<T>,
    options?: RequestOptions,
  ): Promise<T>;
  /** Send a command or shell command through the ledger, from its composer
   * draft when it has one. */
  send(
    target: Selection,
    input: ComposerInput,
    origin?: RequestOrigin,
    capture?: DraftSendCapture,
  ): Promise<SendOutcome>;
  group(target: Selection): IntentGroup;
  attachments(parts: PromptPart[], sidecarId: string): Promise<PromptPart[]>;
  prompt(
    parts: PromptPart[],
    selection: PromptChoices,
    capture?: DraftSendCapture,
    mode?: PromptDelivery,
    target?: Selection,
  ): Promise<SendOutcome>;
  deliveryVerdict(
    target: Selection,
    input: DeliveryComposerInput,
  ): DeliveryVerdict;
  abort(target?: Selection, options?: RequestOptions): Promise<void>;
  rename(target: Selection, title: string): Promise<ContentSession>;
  archive(target: Selection, archived: boolean): Promise<ContentSession>;
  remove(target: Selection): Promise<void>;
  fork(target: Selection, through?: string): Promise<ContentSession>;
  compact(target: Selection, model: ModelRef): Promise<void>;
  resumingQueue(target: Selection): boolean;
  resumeQueue(target: Selection): Promise<SessionQueueResumeResult>;
  revert(
    target: Selection,
    messageID: string,
    options?: RequestOptions,
    code?: boolean,
  ): Promise<ContentSession>;
  restore(target: Selection, options?: RequestOptions): Promise<ContentSession>;
  working(target: Selection): boolean;
  pendingWrites?(target: Selection): SessionWrite[];
  familyEntries(target: Selection): IndexEntry[];
  permission(input: PermissionReply & { sidecarId?: string }): Promise<void>;
  question(input: { requestID: string; answers?: string[][] }): Promise<void>;
  location(target: Selection, id: string): string;
  inTask(target: Selection): boolean;
  family(selection: Selection): Selection;
  child(id: string): Selection;
}
/** Directory cached on a created or warm transcript before index delivery. */
export function cachedSessionDirectory(
  session: Partial<Pick<ClientSession, "transcripts">>,
  target: Selection,
): string | undefined {
  const created = session.transcripts?.createdInfo?.(target);
  if (created?.id === target.sessionID) return created.directory;
  const cached = session.transcripts?.get(target)?.state.info;
  return cached?.id === target.sessionID ? cached.directory : undefined;
}

/** Session-bound operations capture their target before asynchronous resolution. */
/** Whether a fresh composer send should be sealed into the browser's held-send
 * queue immediately because its server transport is not attached yet. */
export function shouldHoldOfflineSend(
  input: OutboxInput,
  attached: boolean,
  resuming: boolean,
): boolean {
  return !resuming && !attached && input.kind === undefined;
}

export function isSessionOperationActive(
  operations: readonly { state: { method: string; phase: string } }[],
  method: string,
): boolean {
  return operations.some(({ state }) =>
    state.method === method &&
    !["succeeded", "failed", "released"].includes(state.phase)
  );
}

export function createSessionActions(o: {
  resources: ServerResources;
  session:
    & Pick<ClientSession, "state">
    & Partial<Pick<ClientSession, "transcripts" | "subscribe">>;
  factory?: StateFactory;
  reportOperation?: import("./failure-features.ts").OperationReportPort;
  promptCommitted?(message: import("@otk/protocol").UserMessage): void;
  sendNotice?(
    target: Selection,
    id: string,
    feedback?: import("./send-outcome.ts").SendNotice,
  ): void;
  current: CurrentClient;
  prompts?: ReturnType<typeof createPromptRecords>;
  drafts?: Pick<Drafts, "consumeSentSelection">;
  recallRecords?: NonNullable<import("./drafts.ts").Drafts["recallRecords"]>;
  takeRecalledPrompt?(
    target: Selection,
    prompts: readonly OutboxInput[],
    remove: () => Promise<boolean>,
    stop?: boolean,
  ): Promise<
    { accepted: boolean; recovery?: import("./drafts.ts").DraftRecovery }
  >;
  keepQuestionText?(target: Selection, text: readonly string[]): void;
  revertReady?(target: Selection): Promise<void> | undefined;
  branchHistory?:
    & Pick<BranchHistory, "prepare" | "beforeCommit" | "restored">
    & Partial<Pick<BranchHistory, "beforeSend" | "outboxScope">>;
  /** Wrap the common submission lifetime, including shell/native commands. */
  submitted?<T>(target: Selection, action: () => Promise<T>): Promise<T>;
}): SessionActions {
  const { resources, session, current } = o;
  // Native boundary changes and committing submissions share this admission
  // boundary. A Send cannot inspect an old native stage while Revert is in flight.
  const mutations = new Map<string, Promise<void>>();
  const changeBoundary = (
    target: Selection,
    action: () => Promise<ContentSession>,
  ) => {
    const key = sessionKey(target.sidecarId, target.sessionID);
    const result = Promise.resolve(mutations.get(key)).then(action);
    // Waiters borrow settlement, not the result of someone else's action.
    const settled = result.then(() => {}, () => {}).finally(() => {
      if (mutations.get(key) === settled) mutations.delete(key);
    });
    mutations.set(key, settled);
    return result;
  };
  const boundaryReady = (target: Selection): Promise<void> | undefined => {
    const key = sessionKey(target.sidecarId, target.sessionID);
    const reconciliation = o.revertReady?.(target);
    if (!mutations.has(key) && !reconciliation) return;
    return (async () => {
      while (mutations.has(key)) await mutations.get(key);
      await reconciliation;
    })();
  };
  const recoverOutbox = async (
    target: Selection,
    messageIDs: readonly string[],
    stop = false,
  ) => {
    const rpc = resources.sidecars.connection(target.sidecarId).rpc;
    if ((!o.recallRecords && !o.takeRecalledPrompt) || !messageIDs.length) {
      return false;
    }
    const prompts: OutboxInput[] = [];
    for (const messageID of messageIDs) {
      const prompt = await rpc.call("session.outbox.input", {
        sessionID: target.sessionID,
        messageID,
      });
      if (prompt) prompts.push(prompt);
    }
    const messageID = prompts[0]?.messageID;
    if (!messageID) return false;
    async function remove(): Promise<boolean> {
      return (await rpc.call("session.outbox.recall", {
        sessionID: target.sessionID,
        messageID: messageID!,
        ...(prompts.length > 1
          ? { additional: prompts.slice(1).map(({ messageID }) => messageID) }
          : {}),
      })).recalled;
    }
    let accepted: boolean;
    let recovery: import("./drafts.ts").DraftRecovery | undefined;
    if (o.recallRecords && o.prompts) {
      let confirmed = false;
      const recoverPartialRecall = async function (): Promise<boolean> {
        let recovered = false;
        for (const { messageID } of prompts) {
          let status = await promptStatus(target, messageID);
          if (status?.item?.recallable) {
            const result = await rpc.call("session.outbox.recall", {
              sessionID: target.sessionID,
              messageID,
            });
            if (result.recalled) status = await promptStatus(target, messageID);
          }
          if (status?.state.phase !== "withdrawn" || !status.afterRecall) {
            continue;
          }
          const removed = new Map([[messageID, status.afterRecall]]);
          // Preserve each successful withdrawal before the batch's promoted
          // records release browser custody. Reuse the record owner's exact-ID
          // settlement so the outer batch cannot drop an already-restored draft.
          await o.prompts!.resumeRecall(
            messageID,
            () => Promise.resolve({ removed }),
            () => Promise.resolve({ removed }),
          );
          recovered = true;
        }
        return recovered;
      };
      const removeAndVerify = async function (): Promise<RecallVerdict> {
        confirmed = await remove();
        if (!confirmed) {
          confirmed = await recoverPartialRecall();
          return "forwarded";
        }
        const removed = new Map<string, string>();
        for (const { messageID } of prompts) {
          const status = await promptStatus(target, messageID);
          if (status?.state.phase !== "withdrawn" || !status.afterRecall) {
            throw new Error(
              "Could not verify the recalled prompt's new custody.",
            );
          }
          removed.set(messageID, status.afterRecall);
        }
        return { removed };
      };
      await o.recallRecords(
        sessionKey(target.sidecarId, target.sessionID),
        prompts,
        removeAndVerify,
      );
      accepted = confirmed;
    } else {
      ({ accepted, recovery } = await o.takeRecalledPrompt!(
        target,
        prompts,
        remove,
        stop,
      ));
    }
    if (accepted && stop && recovery) {
      const finish = (run: () => void) => () => {
        run();
        o.sendNotice?.(target, messageID);
      };
      o.sendNotice?.(target, messageID, {
        kind: "info",
        text: "Stopped before it started. Draft kept separately.",
        action: { label: "Recover draft", run: finish(recovery.run) },
        secondaryAction: {
          label: "Discard draft",
          run: finish(recovery.discard),
        },
      });
    }
    return accepted;
  };
  function promptStatus(target: Selection, messageID: string) {
    return resources.sidecars.connection(target.sidecarId).rpc.call(
      "session.outbox.status",
      { sessionID: target.sessionID, messageID },
    );
  }
  function projectRestoredPrompt(target: Selection, record: LocalPromptRecord) {
    // Display locally held input without issuing a request. Its identity stays
    // stable when the ledger takes custody.
    session.transcripts?.restoreTarget(target);
    ledger(target).local(record);
  }
  async function restorePrompt(
    target: Selection,
    record: LocalPromptRecord,
    evidence?: StorageReconcileState,
  ): Promise<void> {
    const owner = o.prompts;
    if (!owner || record.phase === "draft") return;
    projectRestoredPrompt(target, record);
    const messages = ledger(target);
    if (record.phase === "sending") {
      if (inFlight.has(record.messageID)) return;
      const verdict = await owner.reconcile(
        record.messageID,
        async () => checkSend(evidence ?? await outboxEvidence()),
      );
      const settled = owner.get(record.messageID);
      if (settled?.phase === "not-sent") messages.local(settled);
      else if (!settled) messages.acknowledged(record.messageID);
      // Absent: the ledger never admitted it. The pump hands it over under
      // its own identity (addendum 6). An older version's attempted send
      // never comes here: it ends with its input kept for Edit.
      if (verdict === "absent") {
        owner.releaseUnattempted(record.messageID);
        released.add(record.messageID);
        pump(target.sidecarId);
      }
    } else if (record.phase === "recalling") {
      await owner.resumeRecall(record.messageID, checkRemoval, resumeRemoval);
      messages.clearLocal(record.messageID);
    }
    /** Without restored evidence, the ledger's own status. The ledger cannot
     * see an older version's direct send, so its absence proves nothing. */
    async function outboxEvidence(): Promise<StorageReconcileState> {
      const status = await promptStatus(target, record.messageID);
      return status
        ? { state: "current", outbox: status }
        : { state: record.legacy ? "unknown" : "absent" };
    }
    function checkSend(found: StorageReconcileState) {
      const held = heldSendEvidence(
        found,
        !!record.legacy,
        !!record.unattempted,
      );
      if (held !== "current") return held;
      const item = found.state === "current" ? found.outbox?.item : undefined;
      return item?.messageID === record.messageID
        ? { handoff: () => messages.adopt(item) }
        : true as const;
    }
    async function checkRemoval(fresh = false) {
      const status = fresh || evidence === undefined
        ? await promptStatus(target, record.messageID)
        : evidence.state === "current"
        ? evidence.outbox ?? null
        : null;
      if (status?.state.phase === "withdrawn" && status.afterRecall) {
        return { removed: new Map([[record.messageID, status.afterRecall]]) };
      }
      // Still recallable: the earlier removal has not landed yet.
      return status?.item?.recallable
        ? "queued" as const
        : "forwarded" as const;
    }
    async function resumeRemoval(): Promise<RecallVerdict> {
      await resources.sidecars.connection(target.sidecarId).rpc.call(
        "session.outbox.recall",
        {
          sessionID: target.sessionID,
          messageID: record.messageID,
        },
      );
      const status = await checkRemoval(true);
      if (status === "queued") {
        throw new Error("Still waiting to recall this prompt.");
      }
      return status;
    }
  }
  const ledgers = new Map<
    string,
    { target: Selection; view: PromptLedgerView }
  >();
  const ledger = (target: Selection) => {
    const key = sessionKey(target.sidecarId, target.sessionID);
    let value = ledgers.get(key)?.view;
    if (value) return value;
    const rpc = () => resources.sidecars.connection(target.sidecarId).rpc;
    const id = (messageID: string) => ({
      sessionID: target.sessionID,
      messageID,
    });
    value = createPromptLedgerView({
      target: { ...target },
      factory: o.factory,
      transcript: () => session.transcripts?.get(target),
      sessionIdle: () => !working(target),
      committed: o.promptCommitted,
      localRecord(messageID) {
        const row = o.prompts?.get(messageID);
        return row?.phase === "merged" ? undefined : row;
      },
      nativeRecall: () =>
        resources.advertised(
          target.sidecarId,
          "promptDelivery",
          target.sessionID,
        ),
      ports: {
        async cancelLocal(messageID) {
          if (
            canCancelLocalSending(
              o.prompts?.get(messageID),
              localUnsentIDs.has(messageID),
              dispatchedIDs.has(messageID),
            )
          ) {
            cancelUndispatchedLocal(target, [messageID]);
            return;
          }
          await admissions.settled(key);
          const record = o.prompts?.get(messageID);
          if (
            canCancelLocalSending(
              record,
              localUnsentIDs.has(messageID),
              dispatchedIDs.has(messageID),
            )
          ) {
            cancelUndispatchedLocal(target, [messageID]);
          } else if (record?.phase === "not-sent") {
            if (o.prompts?.edit(messageID)) {
              ledger(target).clearLocal(messageID);
            }
          } else await recoverOutbox(target, [messageID]);
        },
        recall: (messageID) => recoverOutbox(target, [messageID]),
        check: (messageID) =>
          rpc().call("session.outbox.check", id(messageID), {
            owner: target.sessionID,
            presentation: "delivery",
          }),
        consent: (messageID, boundary) =>
          rpc().call("session.outbox.consent", { ...id(messageID), boundary }),
        resend: (messageID) =>
          rpc().call("session.outbox.retry", id(messageID)),
        edit(messageID) {
          if (o.prompts?.edit(messageID)) ledger(target).clearLocal(messageID);
        },
        sendLocalAgain(messageID) {
          const row = o.prompts?.get(messageID);
          if (row?.phase !== "not-sent" || row.reason) return;
          if (row.input) {
            return sendComposerInput(
              target,
              row.input,
              "composer",
              undefined,
              row,
            );
          }
          return sendPromptRecord(
            target,
            serialize(row.content),
            row.content,
            undefined,
            "queue",
            row,
          );
        },
        failed: (cause) => o.reportOperation?.(operationFailure(cause)),
      },
    });
    ledgers.set(key, { target: { ...target }, view: value });
    return value;
  };
  const releaseOutbox = resources.observe?.({
    frame(sidecarId, frame, accepted) {
      if (accepted && frame.t === "session.outbox" && frame.sessionID) {
        const target = { sidecarId, sessionID: frame.sessionID };
        const owner = ledger(target);
        owner.frame(frame.items, frame.settled);
        if (frame.rejection) {
          owner.rejected(frame.rejection.messageID, frame.rejection.failure);
        }
        if (frame.rejection && owner.submitted(frame.rejection.messageID)) {
          o.reportOperation?.(
            operationFailure(new RequestFailure(frame.rejection.failure), {
              facts: { target },
              referenceOnly: true,
            }),
          );
        }
      }
    },
  });
  const selectedEntry = (): IndexEntry | undefined => {
    const target = session.state.selection;
    return target
      ? resources.entry(target.sidecarId, target.sessionID)
      : undefined;
  };
  let publishedInfo: ContentSession | undefined;
  const info = (): ContentSession | undefined =>
    publishedInfo = liveSessionInfo(
      session.state.info,
      selectedEntry(),
      publishedInfo,
    );
  const taskFor = (target: Selection, id = target.sessionID) => {
    const member = resources.entry(target.sidecarId, id)?.hierarchy?.membership;
    return member?.kind === "assigned"
      ? resources.inbox(target.sidecarId).state.inbox.tasks.find((task) =>
        task.id === member.taskID
      )
      : undefined;
  };
  const directory = async (target: Selection): Promise<string> => {
    const known = resources.entry(target.sidecarId, target.sessionID);
    if (known) return known.directory;
    const selected = info();
    if (
      selected?.id === target.sessionID &&
      session.state.selection?.sidecarId === target.sidecarId
    ) return selected.directory;
    const cached = cachedSessionDirectory(session, target);
    if (cached) return cached;
    return (await resources.sidecars.connection(target.sidecarId).rpc.call(
      "session.get",
      { sessionID: target.sessionID },
    )).directory;
  };
  const act = async <T>(
    target: Selection,
    action: (directory: string) => Promise<T>,
    options?: RequestOptions,
  ): Promise<T> => {
    const visit = options ??
      new IntentGroup(
        resources.sidecars.connection(target.sidecarId).rpc.intent(),
      ).options("visit", target.sessionID);
    const path = await directory(target);
    if (resources.entry(target.sidecarId, target.sessionID)?.deleted) {
      throw new Error("This session was deleted from the agent service");
    }
    return await resources.inbox(target.sidecarId).act(
      path,
      () => {
        if (resources.entry(target.sidecarId, target.sessionID)?.deleted) {
          throw new Error("This session was deleted from the agent service");
        }
        return action(path);
      },
      visit,
      target.sessionID,
    );
  };
  const writes = createSessionWrites({
    connection: (id) => resources.sidecars.connection(id),
    factory: o.factory,
    failed: (target, cause) =>
      o.reportOperation?.(operationFailure(cause, {
        facts: { actionLabel: "Saving session change", target },
      })),
    dispatch(target, choice, options) {
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      const { sessionID } = choice;
      const group = new IntentGroup(options.intent ?? rpc.intent());
      const interrupt = group.options("interrupt", sessionID);
      const visit = group.options("visit", sessionID);
      // On reload, rejoin the dispatched mutation directly. Repeat neither
      // directory preparation nor a prerequisite interrupt after admission.
      const send = async () => {
        switch (choice.kind) {
          case "archive":
            return await rpc.call("session.archive", {
              sessionID,
              archived: choice.archived,
            }, options);
          case "rename":
            return await rpc.call("session.rename", {
              sessionID,
              title: choice.title,
            }, options);
          case "fork":
            return await rpc.call("session.fork", {
              sessionID,
              through: choice.through,
            }, options);
          case "delete":
            if (!options.choice?.admission && working(target)) {
              await rpc.call("session.abort", { sessionID }, interrupt);
            }
            await rpc.call("session.delete", { sessionID }, options);
        }
      };
      return (options.choice?.admission ? send() : act(target, send, visit))
        .then((result) => {
          if (
            result && (choice.kind === "rename" || choice.kind === "archive")
          ) {
            resources.confirmSessionWrite?.(
              target.sidecarId,
              result,
              choice.kind === "rename" ? "title" : "archived",
            );
          }
          return result;
        });
    },
  });
  if (typeof document !== "undefined") {
    resources.observe?.({
      frame(id, frame) {
        if (frame.t === "welcome") writes.restore(id);
      },
    });
  }
  const ensureTarget = (target: Selection) => {
    if (resources.entry(target.sidecarId, target.sessionID)?.deleted) {
      throw new Error("This session was deleted from the agent service");
    }
  };
  /** The one admission port. A prompt's branch hold is the ledger's own; a
   * command or shell command keeps the browser's branch preparation, as
   * before it joined the ledger. */
  const submission = (
    target: Selection,
    captured: IntentGroup,
    kind: OutboxInput["kind"],
  ): SessionSubmission =>
    createSessionSubmission({
      sessionID: target.sessionID,
      group: () => captured,
      directory: () => directory(target),
      inbox: resources.inbox(target.sidecarId),
      beforeDispatch: () => ensureTarget(target),
      wrap: (action, capture) => {
        const admit = async () => {
          ensureTarget(target);
          if (ledgerKind({ kind }) === "prompt") return action();
          const changing = boundaryReady(target);
          if (changing) await changing;
          const allowed = await o.branchHistory?.beforeSend?.(
            target,
            capture?.draft,
          );
          await o.branchHistory?.beforeCommit(
            target,
            undefined,
            allowed,
            capture?.draft,
          );
          return await action();
        };
        return o.submitted ? o.submitted(target, admit) : admit();
      },
    });
  const attachments = async (
    parts: PromptPart[],
    sidecarId: string,
  ): Promise<PromptPart[]> => {
    if (!parts.some((part) => part.kind === "file")) return parts;
    const policy = resources.sidecars.connection(sidecarId).attachments;
    if (!policy) throw new Error("Attachment policy is not available yet");
    return await prepareAttachments(
      parts,
      sidecarId,
      policy,
      async (origin, refs) =>
        (await resources.sidecars.connection(origin).rpc.call(
          "history.attachments",
          { refs },
          { presentation: "delivery" },
        )).items,
    );
  };
  const working = (target: Selection) =>
    sessionRunning(
      resources.inbox(target.sidecarId).entities,
      entityKey("session", target.sessionID),
    );
  const compacting = (target: Selection) =>
    isSessionOperationActive(
      resources.sidecars.connection(target.sidecarId).requests.operations(
        target.sessionID,
      ),
      "session.compact",
    );
  const deliveryFacts = (target: Selection) => {
    const evidence = sessionEvidence(
      resources.inbox(target.sidecarId).entities,
      entityKey("session", target.sessionID),
    );
    return {
      run: compacting(target)
        ? "compacting"
        : evidence?.nativeRun
        ? "running"
        : evidence?.continuation || evidence?.retry
        ? "continuing"
        : evidence
        ? "idle"
        : "unknown",
      supportsSteer: () =>
        resources.advertised(
          target.sidecarId,
          "promptDelivery",
          target.sessionID,
        ),
    } as const;
  };
  /** One composer send into the Prompt Ledger. The browser record holds the
   * input until the ledger's receipt; an unclear outcome is reconciled by
   * the exact ID, never sent again. */
  async function admitRecord(
    target: Selection,
    input: OutboxInput,
    group: IntentGroup,
    records: NonNullable<typeof o.prompts>,
    { sending = false, resuming = false, origin = "composer", capture }: {
      /** The record is already an unacknowledged intent (no draft). */
      sending?: boolean;
      /** True when invoked by the offline held-send pump on reconnect. */
      resuming?: boolean;
      origin?: RequestOrigin;
      capture?: DraftSendCapture;
    } = {},
  ): Promise<SendOutcome> {
    const { messageID } = input;
    if (!sending && !records.send(messageID, composerInput(input))) {
      throw new Error("This prompt is no longer available to send.");
    }
    const existing = records.get(messageID);
    if (
      !resuming && existing?.phase === "sending" && !existing.envelope &&
      !existing.legacy
    ) {
      localUnsentIDs.add(messageID);
    }
    inFlight.add(messageID);
    const localAbort = new AbortController();
    localSendAborts.set(messageID, localAbort);
    const view = ledger(target);
    const intent = group.options("send", target.sessionID).intent;
    const showLocal = () => {
      const row = records.get(messageID);
      if (row?.phase === "sending" || row?.phase === "not-sent") {
        view.local(row, intent);
      }
    };
    showLocal();
    let dispatched = false;
    try {
      if (shouldHoldOfflineSend(input, attached(target), resuming)) {
        const promptInput = input as OutboxPrompt;
        const parts = promptInput.parts.some(isRecalledAttachment)
          ? promptInput.parts
          : await sendableParts(target, promptInput.parts);
        const branchScope = "branchScope" in promptInput
          ? promptInput.branchScope
          : o.branchHistory?.outboxScope?.(target);
        const request: OutboxPrompt = {
          ...promptInput,
          parts: parts as OutboxPrompt["parts"],
          mode: "normal",
          delivery: promptInput.delivery === "steer" ? "steer" : "idle",
          ...(branchScope ? { branchScope } : {}),
        };
        let sealed: boolean;
        try {
          localAbort.signal.throwIfAborted();
          sealed = records.seal(messageID, sealedEnvelope(request));
        } catch {
          throw new Error(
            "This message could not be kept in the browser, so it was not sent.",
          );
        }
        if (!sealed) {
          throw new Error("This prompt is no longer available to send.");
        }
        released.add(messageID);
        showLocal();
        return { kind: "accepted", messageID };
      }
      const receipt = await admissions.track(
        sessionKey(target.sidecarId, target.sessionID),
        cancellableAdmission(
          enqueue(
            target,
            input,
            group,
            () => {
              dispatched = true;
              localUnsentIDs.delete(messageID);
              dispatchedIDs.add(messageID);
            },
            origin,
            capture,
            (request) => {
              // The exact request is kept before it goes on the wire, so the
              // pump can hand the same bytes over again (addendum 6).
              let sealed: boolean;
              try {
                sealed = records.seal(messageID, sealedEnvelope(request));
              } catch {
                throw new Error(
                  "This message could not be kept in the browser, so it was not sent.",
                );
              }
              if (!sealed) {
                throw new Error("This prompt is no longer available to send.");
              }
            },
            localAbort.signal,
          ),
          localAbort.signal,
          () => !dispatched,
        ),
      );
      retries.get(messageID)?.cancel?.();
      retries.delete(messageID);
      const browserRecord = records.get(messageID);
      const sent = capture?.draft ??
        (browserRecord?.phase === "sending"
          ? browserRecord.content
          : undefined);
      records.receipt(messageID, () => {
        view.adopt({
          messageID,
          createdAt: Date.now(),
          intent: input.kind === undefined && input.delivery === "steer"
            ? "steer"
            : "queue",
          ...(input.kind === "command" || input.kind === "shell"
            ? { kind: input.kind }
            : {}),
          parts: ledgerInputParts(input),
          state: receipt.state,
        }, input.kind === "shell" ? undefined : input);
        if (sent && input.kind !== "shell") {
          o.drafts?.consumeSentSelection(
            sessionKey(target.sidecarId, target.sessionID),
            sent,
            capture?.draft ? capture.choices : undefined,
          );
        }
      });
      localUnsentIDs.delete(messageID);
      view.acknowledged(messageID);
      return { kind: "accepted", messageID };
    } catch (cause) {
      if (localAbort.signal.aborted && !dispatched) return { kind: "canceled" };
      const outcome = refusedSend(cause);
      const refusal = sendFailure(cause, dispatched, connected(target));
      if (refusal) {
        records.failSend(messageID, refusal);
        localUnsentIDs.delete(messageID);
      } else retryLater(target, messageID);
      if (!records.get(messageID)) view.acknowledged(messageID);
      showLocal();
      const held = records.get(messageID);
      // Still held: the browser has it and the pump will hand it over.
      return held?.phase === "not-sent"
        ? outcome
        : { kind: "accepted", messageID };
    } finally {
      if (localSendAborts.get(messageID) === localAbort) {
        inFlight.delete(messageID);
        dispatchedIDs.delete(messageID);
        localSendAborts.delete(messageID);
      }
    }
  }
  /** Whether the Send's server is welcomed now: the state that drives the
   * pump. */
  function connected(target: Selection): boolean {
    return resources.sidecars.state.list.some((server) =>
      server.id === target.sidecarId && server.status === "connected"
    );
  }
  /** Whether the Send's server socket is welcomed and accepting RPCs now
   * (either settled or still attaching its view baseline). */
  function attached(target: Selection): boolean {
    return resources.sidecars.state.list.some((server) =>
      server.id === target.sidecarId &&
      (server.status === "connected" || server.attaching === true)
    );
  }
  /** Sends this browser holds whose handoff is running now. */
  const inFlight = new Set<string>();
  const dispatchedIDs = new Set<string>();
  /** Positive, tab-local proof: never inferred from an absent active RPC. */
  const localUnsentIDs = new Set<string>();
  const localSendAborts = new Map<string, AbortController>();

  function cancelUndispatchedLocal(
    target: Selection,
    filter?: readonly string[],
  ): string[] {
    const key = sessionKey(target.sidecarId, target.sessionID);
    const ids = (o.prompts?.bubbles(key) ?? []).filter((row) =>
      canCancelLocalSending(
        row,
        localUnsentIDs.has(row.messageID),
        dispatchedIDs.has(row.messageID),
      ) &&
      (!filter || filter.includes(row.messageID))
    ).map((row) => row.messageID);
    if (ids.length) o.prompts?.cancelSending(ids);
    for (const id of ids) {
      localSendAborts.get(id)?.abort(
        new DOMException("Sending was cancelled.", "AbortError"),
      );
      retries.get(id)?.cancel?.();
      retries.delete(id);
      released.delete(id);
      localUnsentIDs.delete(id);
      ledger(target).clearLocal(id);
    }
    return ids;
  }

  function pendingSendingIDs(target: Selection): string[] {
    return (o.prompts?.bubbles(
      sessionKey(target.sidecarId, target.sessionID),
    ) ?? [])
      .filter((row) =>
        row.phase === "sending" &&
        (!localUnsentIDs.has(row.messageID) || dispatchedIDs.has(row.messageID))
      )
      .map((row) => row.messageID);
  }
  /** Held Sends the pump owns: a live Send after a recoverable failure, or a
   * restored one its reload reconciliation found absent. A restored Send
   * waits for that verdict, so a recalled one is never handed over again. */
  const released = new Set<string>();
  /** Scheduled retries after a recoverable failure, by message ID. */
  const retries = new Map<string, { attempts: number; cancel?: () => void }>();
  function retryLater(target: Selection, messageID: string) {
    released.add(messageID);
    const retry = retries.get(messageID) ?? { attempts: 0 };
    retry.cancel?.();
    retry.attempts++;
    retry.cancel = afterDelay(retryDelay(retry.attempts), () => {
      retry.cancel = undefined;
      pump(target.sidecarId);
    });
    retries.set(messageID, retry);
  }
  /** The pending pump (addendum 6): every Send this browser holds is handed
   * to the ledger under its own identity whenever its server is welcomed.
   * The ledger admits a repeated identity once, so this never duplicates. */
  function pump(sidecarId?: string): void {
    const records = o.prompts;
    if (!records) return;
    const held = records.pending();
    const ids = new Set(held.map(({ messageID }) => messageID));
    for (const id of released) if (!ids.has(id)) released.delete(id);
    for (const row of held) {
      if (!released.has(row.messageID)) continue;
      const target = promptTargetFromKey(row.session);
      if (!target || sidecarId && target.sidecarId !== sidecarId) continue;
      if (inFlight.has(row.messageID) || retries.get(row.messageID)?.cancel) {
        continue;
      }
      if (!connected(target)) continue;
      void resume(target, row).catch(() => retryLater(target, row.messageID));
    }
  }
  async function resume(target: Selection, row: LocalPromptRecord) {
    const records = o.prompts!;
    const rpc = resources.sidecars.connection(target.sidecarId).rpc;
    projectRestoredPrompt(target, row);
    await admitRecord(
      target,
      heldSendRequest(target, row),
      new IntentGroup(rpc.intent()),
      records,
      { sending: true, resuming: true },
    );
  }
  let stopPump: (() => void) | undefined;
  {
    const versions = new Map<string, number | undefined>();
    stopPump = resources.sidecars.subscribe((state) => {
      for (const server of state.list) {
        if (server.status !== "connected") continue;
        if (versions.get(server.id) === server.connectionVersion) continue;
        versions.set(server.id, server.connectionVersion);
        // A new welcome: retry at once instead of waiting out a backoff.
        for (const [id, retry] of retries) {
          retry.cancel?.();
          retries.set(id, { attempts: 0 });
        }
        queueMicrotask(() => pump(server.id));
      }
    });
  }
  /** The ledger enqueue runs inside the one session submission port: the same
   * target check, request intent, lifetime and bookkeeping as every Send. */
  async function enqueue(
    target: Selection,
    input: OutboxInput,
    group: IntentGroup,
    dispatched: () => void,
    origin: RequestOrigin = "composer",
    capture?: DraftSendCapture,
    seal?: (request: OutboxInput) => void,
    localAbortSignal?: AbortSignal,
  ) {
    const messageID = input.messageID;
    let receipt: import("@otk/protocol").OutboxWriteReceipt | undefined;
    let failure: { cause: unknown } | undefined;
    const outcome = await submission(target, group, input.kind)(
      async (options, dispatch) => {
        try {
          // A command's attachments get the full preparation its RPC had; a
          // prompt's were checked against policy before its record was sent.
          const parts = input.kind === "shell"
            ? []
            : input.kind === "command"
            ? await attachments(input.parts ?? [], target.sidecarId)
            : await sendableParts(target, input.parts);
          // A sealed request keeps its branch scope: the same bytes again.
          const branchScope = input.kind === undefined
            ? "branchScope" in input
              ? input.branchScope
              : o.branchHistory?.outboxScope?.(target)
            : undefined;
          const request = {
            ...input,
            ...(input.kind === "shell"
              ? {}
              : { parts: parts as OutboxPrompt["parts"] }),
            ...(input.kind === undefined
              ? {
                mode: "normal",
                delivery: input.delivery === "steer" ? "steer" : "idle",
                ...(branchScope ? { branchScope } : {}),
              }
              : {}),
          } as OutboxInput;
          localAbortSignal?.throwIfAborted();
          seal?.(request);
          dispatch();
          dispatched();
          receipt = await resources.sidecars.connection(target.sidecarId).rpc
            .call("session.outbox.enqueue", request, {
              ...options,
              presentation: "delivery",
            });
          return { outbox: receipt };
        } catch (cause) {
          // Keep the original cause: its reason is the record's Not sent line.
          failure = { cause };
          throw cause;
        }
      },
      messageID,
      origin,
      capture,
    );
    if (failure) throw failure.cause;
    if (outcome.kind === "refused" || outcome.kind === "canceled") {
      throw outcome.kind === "refused" && outcome.failure
        ? new RequestFailure(outcome.failure)
        : outcome.kind === "canceled"
        ? new DOMException("Sending was cancelled.", "AbortError")
        : new RequestFailure({
          code: "send.refused",
          retry: "new-intent",
          diagnosticID: randomID(),
          facts: { reason: outcome.reason },
        });
    }
    if (!receipt || outcome.kind !== "accepted") {
      throw new Error("OTK did not acknowledge the prompt.");
    }
    return receipt;
  }
  /** Attachments as the ledger accepts them: uploads present, recalled
   * history attachments read back. */
  async function sendableParts(target: Selection, parts: PromptPart[]) {
    for (const part of parts) {
      if (
        part.kind === "file" && part.source === "upload" &&
        typeof part.dataBase64 !== "string"
      ) {
        throw new Error(`Attach ${part.name} again before sending.`);
      }
    }
    if (!parts.some(isRecalledAttachment)) return parts;
    try {
      return await attachments(parts, target.sidecarId);
    } catch {
      throw new RequestFailure({
        code: "attachment.unavailable",
        retry: "none",
        diagnosticID: randomID(),
        facts: {
          reason: "Attachment unavailable. Edit the prompt to attach it again.",
        },
      });
    }
  }
  /** The composer draft's record, or a new unacknowledged intent for a send
   * with no draft (a palette command, a skill). */
  function recordFor(
    target: Selection,
    records: NonNullable<typeof o.prompts>,
    capture: DraftSendCapture | undefined,
    content: () => Draft,
    retry?: LocalPromptRecord,
    input?: ComposerInput,
  ): { messageID: string; sending: boolean } {
    const local = capture?.promptID && records.get(capture.promptID);
    const tracked = retry ??
      (local && local.phase === "draft" ? local : undefined);
    if (tracked) return { messageID: tracked.messageID, sending: false };
    const row = records.sendIntent(
      sessionKey(target.sidecarId, target.sessionID),
      capture?.draft ?? content(),
      input,
    );
    return { messageID: row.messageID, sending: true };
  }
  async function sendPromptRecord(
    target: Selection,
    parts: PromptPart[],
    selection: PromptChoices,
    capture: DraftSendCapture | undefined,
    deliveryMode: PromptDelivery,
    retry?: LocalPromptRecord,
  ): Promise<SendOutcome> {
    try {
      const { rpc, attachments: policy } = resources.sidecars.connection(
        target.sidecarId,
      );
      if (parts.some(isPromptAttachment)) {
        try {
          if (!policy) {
            throw new Error("Attachment policy is not available yet");
          }
          validateAttachmentBatch(parts, policy);
        } catch (cause) {
          o.reportOperation?.(operationFailure(cause, {
            facts: { action: "session.prompt", target },
          }));
          return refusedSend(cause);
        }
      }
      const records = o.prompts;
      if (!records) throw new Error("Prompts are not available here.");
      const group = new IntentGroup(rpc.intent());
      const { messageID, sending } = recordFor(
        target,
        records,
        capture,
        () =>
          recalledPromptDraft([{
            parts,
            agent: selection.agent,
            model: selection.model,
            variant: selection.variant,
            selectionEdits: selection.selectionEdits,
          }], new Set()),
        retry,
      );
      const afterRecall = recalledVersionOf(records, messageID, retry);
      const request: OutboxPrompt = {
        sessionID: target.sessionID,
        messageID,
        mode: "normal",
        parts: parts.map((part) => ({
          ...part,
          ...(part.mention ? { mention: { ...part.mention } } : {}),
        })),
        agent: selection.agent,
        model: selection.model && { ...selection.model },
        variant: selection.variant,
        ...(selection.selectionEdits
          ? { selectionEdits: [...selection.selectionEdits] }
          : {}),
        delivery: deliveryMode,
        ...(afterRecall ? { afterRecall } : {}),
      };
      return await admitRecord(target, request, group, records, {
        sending,
        capture,
      });
    } catch (cause) {
      return refusedSend(cause);
    }
  }
  /** A command or shell command through the ledger (addendum 1). */
  async function sendComposerInput(
    target: Selection,
    input: ComposerInput,
    origin: RequestOrigin = "composer",
    capture?: DraftSendCapture,
    retry?: LocalPromptRecord,
  ): Promise<SendOutcome> {
    try {
      const records = o.prompts;
      if (!records) throw new Error("Prompts are not available here.");
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      const group = new IntentGroup(rpc.intent());
      const { messageID, sending } = recordFor(
        target,
        records,
        capture,
        () => recalledInputDraft([input], new Set()),
        retry,
        input,
      );
      // Edit keeps the record's ID: a fresh Send names the recalled version
      // it replaces, as a prompt's does.
      const afterRecall = recalledVersionOf(records, messageID, retry);
      return await admitRecord(
        target,
        {
          ...input,
          sessionID: target.sessionID,
          messageID,
          ...(afterRecall ? { afterRecall } : {}),
        } as OutboxInput,
        group,
        records,
        { sending, origin, capture },
      );
    } catch (cause) {
      return refusedSend(cause);
    }
  }
  const admissions = createAdmissions();
  const stopping = new Map<string, Promise<void>>();
  const stopChanges = (o.factory ?? createState)({ revision: 0 });
  const publishStop = () => stopChanges.update((state) => state.revision++);
  const resuming = new Map<string, Promise<SessionQueueResumeResult>>();
  const resumeChanges = (o.factory ?? createState)({ revision: 0 });
  const publishResume = () =>
    resumeChanges.update((state) => {
      state.revision++;
    });
  const resumeRequestReleases = new Map<
    string,
    {
      requests: ReturnType<
        ServerResources["sidecars"]["connection"]
      >["requests"];
      release: () => void;
    }
  >();
  function watchResumeRequests(sidecarId: string): void {
    const requests = resources.sidecars.connection(sidecarId).requests;
    const current = resumeRequestReleases.get(sidecarId);
    if (current?.requests === requests) return;
    current?.release();
    const release = requests.subscribe?.(publishResume) ?? (() => {});
    resumeRequestReleases.set(sidecarId, { requests, release });
  }
  const resumingQueue = (target: Selection): boolean => {
    void resumeChanges.state.revision;
    watchResumeRequests(target.sidecarId);
    const key = sessionKey(target.sidecarId, target.sessionID);
    return resuming.has(key) ||
      isSessionOperationActive(
        resources.sidecars.connection(target.sidecarId).requests.operations(
          target.sessionID,
        ),
        "session.resumeQueue",
      );
  };
  const releaseSession = session.subscribe?.(() => {
    for (const { view } of ledgers.values()) view.syncTranscript();
  });
  const actions: SessionActions = {
    ledger,
    restorePrompt,
    projectRestoredPrompt,
    deliveryVerdict(target, { editable, normal, primary }) {
      const { run, supportsSteer } = deliveryFacts(target);
      // An offer needs a visible active turn; dispatch may also join its
      // continuation. Both borrow the same native run and capability facts.
      const reason = primary.reason ??
        (!editable || !normal || primary.mode !== "send" || !primary.available
          ? "Steering requires an editable message"
          : run !== "running"
          ? "No active turn to steer"
          : !supportsSteer()
          ? "Steering is not supported here"
          : undefined);
      return {
        target: { sidecarId: target.sidecarId, sessionID: target.sessionID },
        queueHint: primary.mode === "send" && normal &&
            (run === "running" || run === "compacting" ||
              ledger(target).unstarted().length)
          ? "Queues after current work"
          : undefined,
        steer: {
          visible: reason === undefined,
          ...(reason === undefined ? { available: true } : {
            available: false,
            hidden: true,
            reason,
          }),
          label: "Steer",
          tooltip: "Steers at the next model step",
        },
      };
    },
    dispose() {
      for (const controller of localSendAborts.values()) controller.abort();
      localSendAborts.clear();
      dispatchedIDs.clear();
      localUnsentIDs.clear();
      stopPump?.();
      for (const retry of retries.values()) retry.cancel?.();
      retries.clear();
      released.clear();
      releaseOutbox?.();
      releaseSession?.();
      for (const { release } of resumeRequestReleases.values()) release();
      resumeRequestReleases.clear();
      resuming.clear();
      for (const { view } of ledgers.values()) view.stop();
      ledgers.clear();
    },
    resumingQueue,
    resumeQueue(target) {
      const key = sessionKey(target.sidecarId, target.sessionID);
      const existing = resuming.get(key);
      if (existing) return existing;
      watchResumeRequests(target.sidecarId);
      if (
        isSessionOperationActive(
          resources.sidecars.connection(target.sidecarId).requests.operations(
            target.sessionID,
          ),
          "session.resumeQueue",
        )
      ) {
        return Promise.resolve({ outcome: "already-running" });
      }
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      const tracked = act(
        target,
        () => rpc.call("session.resumeQueue", { sessionID: target.sessionID }),
      ).finally(() => {
        if (resuming.get(key) === tracked) resuming.delete(key);
        publishResume();
      });
      resuming.set(key, tracked);
      publishResume();
      return tracked;
    },
    activity(target = session.state.selection) {
      if (!target) return { running: false, unstarted: 0 };
      void stopChanges.state.revision;
      return {
        // A command or shell command native is running counts as work, as
        // when the browser held its request (D106).
        running: working(target) || ledger(target).running().length > 0,
        unstarted: ledger(target).unstarted().length,
        stopping: stopping.has(sessionKey(target.sidecarId, target.sessionID)),
      };
    },
    async stop(
      target = current.context().selection,
      mode: StopMode = "interrupt",
    ) {
      const key = sessionKey(target.sidecarId, target.sessionID);
      const currentStop = stopping.get(key);
      if (currentStop) return await currentStop;
      const work = Promise.withResolvers<void>();
      stopping.set(key, work.promise);
      publishStop();
      void (async () => {
        // Prompts OTK still holds are the ledger's: Stop retires them with
        // the native abort and offers them back (phase 5 makes Stop a
        // scheduler operation).
        const rpc = resources.sidecars.connection(target.sidecarId).rpc;
        const recoverShared = !!(o.recallRecords || o.takeRecalledPrompt);
        if (mode === "recall-first") {
          const cancelledLocal = cancelUndispatchedLocal(target);
          const pendingDispatched = pendingSendingIDs(target);
          if (pendingDispatched.length) {
            await admissions.settled(key);
            cancelledLocal.push(
              ...cancelUndispatchedLocal(target, pendingDispatched),
            );
          }
          const serverUnstarted = ledger(target).unstarted().filter((id) =>
            o.prompts?.get(id)?.phase !== "sending"
          );
          let recalledCount = cancelledLocal.length;
          if (serverUnstarted.length && recoverShared) {
            if (await recoverOutbox(target, serverUnstarted, false)) {
              recalledCount += serverUnstarted.length;
            } else if (serverUnstarted.length > 1) {
              for (const id of serverUnstarted) {
                if (
                  ledger(target).unstarted().includes(id) &&
                  await recoverOutbox(target, [id], false)
                ) {
                  recalledCount++;
                }
              }
            }
          }
          if (
            !shouldInterruptAfterRecallFirst({
              recalledCount,
              running: working(target) || ledger(target).running().length > 0,
              hadServerUnstarted: serverUnstarted.length > 0,
            })
          ) return;
        }
        cancelUndispatchedLocal(target);
        const pendingMessageIDs = pendingSendingIDs(target);
        let initial: Promise<PromiseSettledResult<void>> | undefined;
        function interruptRunning() {
          if (!initial && (working(target) || recoverShared)) {
            const abort = recoverShared
              ? rpc.call("session.abort", {
                sessionID: target.sessionID,
                recoverOutbox: true,
                ...(pendingMessageIDs.length ? { pendingMessageIDs } : {}),
              }, { owner: target.sessionID }).then(() => {
                void resources.inbox(target.sidecarId)
                  .acknowledgeIfUnseen(target.sessionID)
                  .catch(() => {});
              })
              : actions.abort(target);
            initial = abort.then(
              () => ({ status: "fulfilled", value: undefined }),
              (reason) => ({ status: "rejected", reason }),
            );
          }
        }
        // While this tab's own Sends are still being admitted, interrupt a
        // run as soon as its authoritative evidence arrives.
        const release = resources.inbox(target.sidecarId).entities
          .observeChanges(interruptRunning);
        try {
          interruptRunning();
          await admissions.settled(key);
        } finally {
          release();
        }
        const interrupt = await initial;
        if (!initial && working(target)) await actions.abort(target);
        if (interrupt?.status === "rejected") throw interrupt.reason;
        if (recoverShared) {
          const ids = await rpc.call("session.outbox.stopped", {
            sessionID: target.sessionID,
          });
          await recoverOutbox(target, ids, true);
        }
      })().then(work.resolve, work.reject);
      try {
        await work.promise;
      } finally {
        stopping.delete(key);
        publishStop();
      }
    },
    rpc: (target) => (method, params, input) =>
      resources.sidecars.connection(target.sidecarId).rpc.call(
        method,
        params,
        input instanceof AbortSignal
          ? { signal: input, owner: target.sessionID }
          : { ...input, owner: target.sessionID },
      ),
    eligibility(target) {
      const entry = resources.entry(target.sidecarId, target.sessionID);
      const shown = session.state.selection?.sidecarId === target.sidecarId &&
        session.state.selection.sessionID === target.sessionID;
      return {
        live: !entry?.deleted,
        close: shown ||
          resources.inbox(target.sidecarId).openedMarks().has(target.sessionID),
      };
    },
    async removeFromTask(target) {
      const entry = resources.entry(target.sidecarId, target.sessionID);
      if (!entry) return;
      const project = {
        sidecarId: target.sidecarId,
        directory: entry.directory,
      };
      const task = taskFor(target);
      if (
        task && entry.hierarchy?.membership?.kind === "assigned" &&
        entry.hierarchy.membership.rootID === target.sessionID
      ) {
        await resources.taskActions(project).remove(task, target.sessionID);
      }
    },
    taskEdit(target) {
      const entry = resources.entry(target.sidecarId, target.sessionID);
      if (!entry || entry.deleted) return;
      const node = entry.hierarchy;
      if (isDiscoveredRoot(node, entry.id)) return { kind: "add" };
      const taskID = node?.taskID;
      if (taskID && isAssignedTaskRoot(node, entry.id, taskID)) {
        return { kind: "move", taskID };
      }
    },
    key() {
      const selected = session.state.selection;
      return selected ? sessionKey(selected.sidecarId, selected.sessionID) : "";
    },
    selectedEntry,
    info,
    directory,
    act,
    send: (target, input, origin, capture) =>
      sendComposerInput(target, input, origin, capture),
    group: (target) =>
      new IntentGroup(
        resources.sidecars.connection(target.sidecarId).rpc.intent(),
      ),
    attachments,
    working,
    familyEntries: (target) =>
      resources.entries().filter((entry) =>
        entry.sidecarId === target.sidecarId &&
        sessionFamily(entry.id, (id) => resources.entry(target.sidecarId, id))
          .includes(target.sessionID)
      ),
    remove(target) {
      return writes.submit(target, {
        kind: "delete",
        sessionID: target.sessionID,
      }) as Promise<void>;
    },
    fork(target, through) {
      return writes.submit(target, {
        kind: "fork",
        sessionID: target.sessionID,
        through,
      }) as Promise<ContentSession>;
    },
    async compact(target, model) {
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      const changing = boundaryReady(target);
      if (changing) await changing;
      await act(
        target,
        async () => {
          const permit = await o.branchHistory?.beforeSend?.(target);
          await o.branchHistory?.beforeCommit(target, undefined, permit);
          return await rpc.call("session.compact", {
            sessionID: target.sessionID,
            model,
          });
        },
      );
    },
    rename(target, title) {
      return writes.submit(target, {
        kind: "rename",
        sessionID: target.sessionID,
        title,
      }) as Promise<ContentSession>;
    },
    archive(target, archived) {
      return writes.submit(target, {
        kind: "archive",
        sessionID: target.sessionID,
        archived,
      }) as Promise<ContentSession>;
    },
    pendingWrites: writes.pending,
    revert(target, messageID, options, code = false) {
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      return changeBoundary(target, () =>
        act(
          target,
          async () => {
            const result = await rpc.call(
              code ? "session.revertCode" : "session.revert",
              {
                sessionID: target.sessionID,
                messageID,
              },
              options,
            );
            return result;
          },
        ));
    },
    restore(target, options) {
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      return changeBoundary(target, () =>
        act(
          target,
          async () => {
            const result = await rpc.call("session.restore", {
              sessionID: target.sessionID,
            }, options);
            o.branchHistory?.restored(target);
            return result;
          },
        ));
    },
    prompt(parts, selection, capture, deliveryMode = "queue", selected) {
      return sendPromptRecord(
        selected ?? current.context().selection,
        parts,
        selection,
        capture,
        deliveryMode,
      );
    },
    async abort(target = current.context().selection, options) {
      const rpc = resources.sidecars.connection(target.sidecarId).rpc;
      await act(
        target,
        () =>
          rpc.call("session.abort", { sessionID: target.sessionID }, options),
      );
    },
    async permission(input) {
      const { sidecarId, ...reply } = input;
      const id = sidecarId ?? current.context().selection.sidecarId;
      const { attention, rpc } = resources.sidecars.connection(id);
      await attention.dispatch({ kind: "permission", input: reply }, rpc, {
        presentation: "feature-owned",
        intent: rpc.intent(),
      }, (send) => act({ sidecarId: id, sessionID: reply.sessionID }, send));
    },
    async question(input) {
      const { selection: target, rpc } = current.context();
      const { attention } = resources.sidecars.connection(target.sidecarId);
      const asking = attention.get("question", input.requestID)?.sessionID ??
        target.sessionID;
      await attention.dispatch(
        {
          kind: "question",
          input,
          keepText: o.keepQuestionText &&
            ((text) => o.keepQuestionText!(target, text)),
        },
        rpc,
        {
          owner: target.sessionID,
          presentation: "feature-owned",
          intent: rpc.intent(),
          facts: {
            target: {
              sidecarId: target.sidecarId,
              sessionID: asking,
              label: resources.entry(target.sidecarId, asking)?.title,
            },
          },
        },
        (send) => act(target, send),
      );
      if (asking !== target.sessionID) {
        void resources.inbox(target.sidecarId)
          .acknowledgeIfUnseen(asking)
          .catch(() => {});
      }
    },
    location(target, id) {
      const value = resources.entry(target.sidecarId, id);
      const task = taskFor(target, id) ??
        (value
          ? undefined
          : taskFor(target, target.rootID ?? target.sessionID));
      return [
        value && resources.checkoutLabel(target.sidecarId, value.directory),
        task?.name ?? value?.title,
      ]
        .filter(Boolean).join(", ");
    },
    inTask(target) {
      return !!taskFor(target);
    },
    family: (selection) =>
      familySelection(
        selection,
        (id) => resources.entry(selection.sidecarId, id),
      ),
    child(id) {
      const selected = session.state.selection!;
      return {
        sidecarId: selected.sidecarId,
        sessionID: id,
        ...(resources.entry(selected.sidecarId, id)
          ? {}
          : { rootID: selected.rootID || selected.sessionID }),
      };
    },
  };
  return actions;
}

function isPromptAttachment(part: PromptPart): boolean {
  return part.kind === "file";
}

function isRecalledAttachment(part: PromptPart): boolean {
  return part.kind === "file" && part.source === "history";
}

/** The command or shell input a browser record keeps for Send again; a
 * prompt's own record content is its input. */
export function composerInput(input: OutboxInput): ComposerInput | undefined {
  if (input.kind !== "command" && input.kind !== "shell") return;
  const {
    sessionID: _session,
    messageID: _message,
    afterRecall: _recall,
    ...rest
  } = input;
  return rest;
}

/** This tab's ledger admissions still waiting for their receipt, per
 * session: Stop waits for them while it watches for a run to interrupt. */
export function createAdmissions(): {
  track<T>(key: string, admission: Promise<T>): Promise<T>;
  settled(key: string): Promise<void>;
} {
  const pending = new Map<string, Set<Promise<unknown>>>();
  return {
    track(key, admission) {
      const set = pending.get(key) ?? new Set();
      pending.set(key, set);
      set.add(admission);
      const done = () => {
        set.delete(admission);
        if (!set.size && pending.get(key) === set) pending.delete(key);
      };
      admission.then(done, done);
      return admission;
    },
    async settled(key) {
      for (let set = pending.get(key); set?.size; set = pending.get(key)) {
        await Promise.allSettled([...set]);
      }
    },
  };
}

/** The recalled version a Send of this record replaces: Edit keeps the
 * record's ID, and the ledger lets a fresh Send take only the tombstone it
 * names. */
export function recalledVersionOf(
  records: { get(messageID: string): unknown },
  messageID: string,
  retry?: { afterRecall?: string },
): string | undefined {
  return retry?.afterRecall ??
    (records.get(messageID) as { afterRecall?: string } | undefined)
      ?.afterRecall;
}
