// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ContentSession,
  IndexEntry,
  ModelRef,
  PermissionReply,
  PromptDelivery,
  PromptInput,
  PromptPart,
} from "@otk/protocol";
import {
  entityKey,
  isAssignedTaskRoot,
  isDiscoveredRoot,
  isSessionID,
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
  type RestoredSubmission,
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
import {
  createSessionDelivery,
  type QueueAdmission,
  type SavedSend,
  type SessionDelivery,
} from "./session-delivery.ts";
import { createState, type StateFactory } from "./state.ts";
import type { DraftSendCapture } from "./drafts.ts";
import { serialize } from "./draft-content.ts";
import type {
  createPromptRecords,
  LocalPromptRecord,
  RecallVerdict,
} from "./prompt-record.ts";
import {
  pendingMessage,
  pendingMessageID,
  type PendingSend,
} from "./pending-send.ts";
import { refusedSend, type SendOutcome } from "./send-outcome.ts";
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

export interface SessionActions {
  delivery(target: Selection): SessionDelivery;
  /** The session's Prompt Ledger projection: every normal prompt's bubble. */
  ledger(target: Selection): PromptLedgerView;
  projectRestoredPrompt(target: Selection, record: LocalPromptRecord): void;
  restorePrompt(
    target: Selection,
    record: LocalPromptRecord,
    evidence?: import("@otk/protocol").OutboxStatus | null,
  ): Promise<void>;
  dispose(): void;
  stop(target?: Selection): Promise<void>;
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
  submission(target: Selection): SessionSubmission;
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
  snapshotSends(): readonly {
    target: Selection;
    sends: readonly SavedSend[];
  }[];
  restoreSend(
    target: Selection,
    saved: SavedSend,
    custody?: import("./session-delivery.ts").SendCustody,
  ): void;
  abort(target?: Selection, options?: RequestOptions): Promise<void>;
  rename(target: Selection, title: string): Promise<ContentSession>;
  archive(target: Selection, archived: boolean): Promise<ContentSession>;
  remove(target: Selection): Promise<void>;
  fork(target: Selection, through?: string): Promise<ContentSession>;
  compact(target: Selection, model: ModelRef): Promise<void>;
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
/** Session-bound operations capture their target before asynchronous resolution. */
export function createSessionActions(o: {
  resources: ServerResources;
  session:
    & Pick<ClientSession, "state">
    & Partial<Pick<ClientSession, "transcripts">>;
  factory?: StateFactory;
  reportOperation?: import("./failure-features.ts").OperationReportPort;
  promptCommitted?(message: import("@otk/protocol").UserMessage): void;
  sendNotice?(
    target: Selection,
    id: string,
    feedback?: import("./session-delivery.ts").SendNotice,
  ): void;
  current: CurrentClient;
  prompts?: ReturnType<typeof createPromptRecords>;
  recallRecords?: NonNullable<import("./drafts.ts").Drafts["recallRecords"]>;
  takeRecalledPrompt?(
    target: Selection,
    prompts: readonly import("@otk/protocol").OutboxPrompt[],
    remove: () => Promise<boolean>,
    stop?: boolean,
  ): Promise<
    { accepted: boolean; recovery?: import("./drafts.ts").DraftRecovery }
  >;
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
  const deliveries = new Map<
    string,
    { target: Selection; owner: SessionDelivery }
  >();
  const recoverOutbox = async (
    target: Selection,
    messageIDs: readonly string[],
    stop = false,
  ) => {
    const rpc = resources.sidecars.connection(target.sidecarId).rpc;
    if ((!o.recallRecords && !o.takeRecalledPrompt) || !messageIDs.length) {
      return false;
    }
    const prompts: import("@otk/protocol").OutboxPrompt[] = [];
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
      const removeAndVerify = async function (): Promise<RecallVerdict> {
        confirmed = await remove();
        if (!confirmed) return "forwarded";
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
    if (accepted && stop) {
      const finish = (run: () => void) => () => {
        run();
        o.sendNotice?.(target, messageID);
      };
      o.sendNotice?.(target, messageID, {
        kind: "info",
        text: recovery
          ? "Stopped before it started. Draft kept separately."
          : "Stopped before it started. Your message is back in the composer.",
        action: recovery &&
          { label: "Recover draft", run: finish(recovery.run) },
        secondaryAction: recovery &&
          { label: "Discard draft", run: finish(recovery.discard) },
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
    evidence?: import("@otk/protocol").OutboxStatus | null,
  ): Promise<void> {
    const owner = o.prompts;
    if (!owner || record.phase === "draft") return;
    projectRestoredPrompt(target, record);
    const messages = ledger(target);
    if (record.phase === "sending") {
      await owner.reconcile(record.messageID, checkSend);
      const settled = owner.get(record.messageID);
      if (settled?.phase === "not-sent") messages.local(settled);
      else if (!settled) messages.acknowledged(record.messageID);
      // The active row already took over in checkSend. A forwarded receipt
      // has no outbox body: leave its in-memory projection for the native
      // transcript to commit by ID, as with a live forwarded publication.
    } else if (record.phase === "recalling") {
      await owner.resumeRecall(record.messageID, checkRemoval, resumeRemoval);
      messages.clearLocal(record.messageID);
    }
    async function checkSend() {
      const status = evidence === undefined
        ? await promptStatus(target, record.messageID)
        : evidence;
      if (!status || status.state.phase === "withdrawn") return false;
      const item = status.item;
      return item?.messageID === record.messageID
        ? { handoff: () => messages.adopt(item) }
        : true;
    }
    async function checkRemoval(fresh = false) {
      const status = fresh || evidence === undefined
        ? await promptStatus(target, record.messageID)
        : evidence;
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
  const delivery = (target: Selection) => {
    const key = sessionKey(target.sidecarId, target.sessionID);
    let value = deliveries.get(key)?.owner;
    if (!value) {
      value = createSessionDelivery({
        target: { ...target },
        reportOperation: o.reportOperation,
        factory: o.factory,
        title: () => resources.entry(target.sidecarId, target.sessionID)?.title,
        transcript: () => session.transcripts?.get(target),
        working: () => working(target),
        notice: (id, feedback) => o.sendNotice?.(target, id, feedback),
        observeReady: (listener) => {
          const release = [
            resources.inbox(target.sidecarId).entities.observeChanges(listener),
            resources.sidecars.connection(target.sidecarId).requests.subscribe(
              listener,
            ),
            resources.sidecars.subscribe(listener),
          ];
          return () => release.forEach((stop) => stop());
        },
        interruptLateStart: () => {
          if (working(target)) {
            void actions.abort(target).catch((cause) => {
              resources.sidecars.connection(target.sidecarId).rpc.feedback(
                target.sessionID,
              ).fail(cause);
            });
          }
        },
        withdraw: (messageID) =>
          resources.sidecars.connection(target.sidecarId).rpc.call(
            "session.withdraw",
            { sessionID: target.sessionID, messageID },
            { owner: target.sessionID, presentation: "delivery" },
          ),
        committed: o.promptCommitted,
        checkSubmission: (messageID) =>
          resources.sidecars.connection(target.sidecarId).rpc.call(
            "session.outbox.check",
            { sessionID: target.sessionID, messageID },
            { owner: target.sessionID, presentation: "delivery" },
          ),
      });
      deliveries.set(key, { target: { ...target }, owner: value });
    }
    return value;
  };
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
  const info = (): ContentSession | undefined =>
    liveSessionInfo(session.state.info, selectedEntry());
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
    return await resources.inbox(target.sidecarId).act(path, () => {
      if (resources.entry(target.sidecarId, target.sessionID)?.deleted) {
        throw new Error("This session was deleted from the agent service");
      }
      return action(path);
    }, visit);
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
  const submission = (
    target: Selection,
    captured?: IntentGroup,
    outbox = false,
    ledger = false,
  ): SessionSubmission =>
    createSessionSubmission({
      sessionID: target.sessionID,
      delivery: delivery(target),
      ...(ledger ? { ledger: true as const } : {}),
      group: () =>
        captured ??
          new IntentGroup(
            resources.sidecars.connection(target.sidecarId).rpc.intent(),
          ),
      directory: () => directory(target),
      inbox: resources.inbox(target.sidecarId),
      beforeDispatch: () => ensureTarget(target),
      wrap: (action, capture, restored) => {
        const admit = async () => {
          ensureTarget(target);
          if (outbox) return action();
          const changing = boundaryReady(target);
          if (changing) await changing;
          if (restored) {
            await o.branchHistory?.beforeCommit(target);
            return await action();
          }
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
    resources.sidecars.connection(target.sidecarId).requests.operations(
      target.sessionID,
    ).some(({ state }) =>
      state.method === "session.compact" &&
      !["succeeded", "failed", "released"].includes(state.phase)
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
  const queuePolicy = (
    target: Selection,
    prompt: PromptInput,
  ): QueueAdmission => ({
    server: true,
    prompt,
    ready() {
      if (resources.entry(target.sidecarId, target.sessionID)?.deleted) {
        return "unavailable";
      }
      const { run, supportsSteer } = deliveryFacts(target);
      if (
        !resources.linked(target.sidecarId, target.sessionID) ||
        run === "compacting"
      ) {
        return "wait";
      }
      if (
        (resources.server(target.sidecarId)?.roster?.instances.length ?? 0) >
          1 &&
        !resources.declares(target.sidecarId, "prompt", target.sessionID)
      ) return "unavailable";
      if (run === "running" || run === "continuing") {
        return prompt.delivery === "steer" && supportsSteer()
          ? "steer"
          : "wait";
      }
      return run === "idle" ? "runnable" : "unknown";
    },
    async missingOnRestore() {
      if (!isSessionID(target.sessionID)) return true;
      if (resources.entry(target.sidecarId, target.sessionID)) return false;
      try {
        await resources.sidecars.connection(target.sidecarId).rpc.call(
          "session.get",
          { sessionID: target.sessionID, purpose: "send" },
          { presentation: "delivery" },
        );
        return false;
      } catch (cause) {
        return cause instanceof RequestFailure &&
          cause.failure.facts?.status === 404;
      }
    },
  });
  const resumeOperation = (
    target: Selection,
    intent?: import("./requests.ts").ClientIntent,
  ) =>
    intent &&
    resources.sidecars.connection(target.sidecarId).requests.operations(
      target.sessionID,
    ).find(({ state }) =>
      state.ref.key === intent.key && state.ref.clientID === intent.clientID
    );
  const submitPrompt = (
    target: Selection,
    request: PromptInput & { afterRecall?: string },
    source:
      | { group: IntentGroup; entry: PendingSend; capture?: DraftSendCapture }
      | RestoredSubmission,
    rpc = resources.sidecars.connection(target.sidecarId).rpc,
  ) => {
    const fresh = "group" in source ? source : undefined;
    return submission(target, fresh?.group, true)(
      async (options, dispatch, messageID) => {
        for (const part of request.parts) {
          if (
            part.kind === "file" && part.source === "upload" &&
            typeof part.dataBase64 !== "string"
          ) {
            throw new Error(`Attach ${part.name} again before sending.`);
          }
        }
        let parts = request.parts;
        if (parts.some(isRecalledAttachment)) {
          try {
            parts = await attachments(parts, target.sidecarId);
          } catch {
            throw new RequestFailure({
              code: "attachment.unavailable",
              retry: "none",
              diagnosticID: randomID(),
              facts: {
                reason:
                  "Attachment unavailable. Edit the prompt to attach it again.",
              },
            });
          }
        }
        const transcript = session.transcripts?.get(target);
        const pending = transcript?.projection.entry(messageID)?.send;
        if (pending && pending.phase !== "committed") {
          transcript?.send?.({
            ...pending,
            message: {
              ...pending.message,
              parts: pendingMessage(messageID, target.sessionID, parts).parts,
            },
          });
        }
        dispatch();
        const branchScope = o.branchHistory?.outboxScope?.(target);
        const outbox = await rpc.call("session.outbox.enqueue", {
          ...request,
          parts,
          mode: "normal",
          messageID,
          delivery: request.delivery === "steer" ? "steer" : "idle",
          ...(branchScope ? { branchScope } : {}),
        }, {
          ...options,
          presentation: "delivery",
        });
        return { outbox };
      },
      "group" in source ? "composer" : source,
      fresh?.entry,
      fresh?.capture,
      queuePolicy(target, request),
    );
  };
  /** One normal prompt into the Prompt Ledger. The browser record holds the
   * input until the ledger's receipt; an unclear outcome is reconciled by
   * the exact ID, never sent again. */
  async function admitRecord(
    target: Selection,
    request: PromptInput & { afterRecall?: string },
    group: IntentGroup,
    records: NonNullable<typeof o.prompts>,
    messageID: string,
  ): Promise<SendOutcome> {
    if (!records.send(messageID)) {
      throw new Error("This prompt is no longer available to send.");
    }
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
      const receipt = await enqueuePrompt(target, request, group, () => {
        dispatched = true;
      });
      records.receipt(messageID, () =>
        view.adopt({
          messageID,
          createdAt: Date.now(),
          intent: request.delivery === "steer" ? "steer" : "queue",
          parts: request.parts,
          state: receipt.state,
        }));
      view.acknowledged(messageID);
      return { kind: "accepted", messageID };
    } catch (cause) {
      const outcome = refusedSend(cause);
      if (!dispatched) {
        records.failSend(
          messageID,
          outcome.kind === "refused"
            ? outcome.reason
            : "Sending was cancelled.",
        );
      } else {
        await records.reconcile(messageID, async () => {
          const status = await promptStatus(target, messageID);
          if (!status || status.state.phase === "withdrawn") return false;
          const item = status.item;
          return item ? { handoff: () => view.adopt(item) } : true;
        }).catch(() => {});
      }
      if (!records.get(messageID)) view.acknowledged(messageID);
      showLocal();
      return records.get(messageID) ? outcome : { kind: "accepted", messageID };
    }
  }
  /** The ledger enqueue runs inside the one session submission port: the same
   * target check, request intent, lifetime and bookkeeping as every Send. */
  async function enqueuePrompt(
    target: Selection,
    request: PromptInput & { afterRecall?: string },
    group: IntentGroup,
    dispatched: () => void,
  ) {
    const messageID = request.messageID!;
    let receipt: import("@otk/protocol").OutboxWriteReceipt | undefined;
    await submission(target, group, true, true)(
      async (options, dispatch) => {
        for (const part of request.parts) {
          if (
            part.kind === "file" && part.source === "upload" &&
            typeof part.dataBase64 !== "string"
          ) {
            throw new Error(`Attach ${part.name} again before sending.`);
          }
        }
        let parts = request.parts;
        if (parts.some(isRecalledAttachment)) {
          try {
            parts = await attachments(parts, target.sidecarId);
          } catch {
            throw new RequestFailure({
              code: "attachment.unavailable",
              retry: "none",
              diagnosticID: randomID(),
              facts: {
                reason:
                  "Attachment unavailable. Edit the prompt to attach it again.",
              },
            });
          }
        }
        const branchScope = o.branchHistory?.outboxScope?.(target);
        dispatch();
        dispatched();
        receipt = await resources.sidecars.connection(target.sidecarId).rpc
          .call("session.outbox.enqueue", {
            ...request,
            messageID,
            parts,
            mode: "normal",
            delivery: request.delivery === "steer" ? "steer" : "idle",
            ...(branchScope ? { branchScope } : {}),
          }, { ...options, presentation: "delivery" });
        return { outbox: receipt };
      },
      "composer",
      {
        intent: group.options("send", target.sessionID).intent!,
        phase: "pending",
        message: pendingMessage(messageID, target.sessionID, request.parts),
      },
    );
    if (!receipt) throw new Error("OTK did not acknowledge the prompt.");
    return receipt;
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
      const group = new IntentGroup(rpc.intent());
      const intent = group.options("send", target.sessionID).intent!;
      const records = o.prompts;
      const local = capture?.promptID && records?.get(capture.promptID);
      const tracked = retry ??
        (local && local.phase === "draft" ? local : undefined);
      const messageID = tracked?.messageID ?? pendingMessageID(intent);
      const message = pendingMessage(messageID, target.sessionID, parts);
      const request: PromptInput & { afterRecall?: string } = {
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
        delivery: deliveryMode,
        ...(tracked?.afterRecall ? { afterRecall: tracked.afterRecall } : {}),
      };
      const source = {
        group,
        entry: { intent, message, phase: "pending" as const },
        capture: tracked ? undefined : capture,
      };
      if (tracked && records) {
        return await admitRecord(target, request, group, records, messageID);
      }
      return await submitPrompt(target, request, source, rpc);
    } catch (cause) {
      return refusedSend(cause);
    }
  }
  const stopping = new Map<string, Promise<void>>();
  const stopChanges = (o.factory ?? createState)({ revision: 0 });
  const publishStop = () => stopChanges.update((state) => state.revision++);
  const actions: SessionActions = {
    delivery,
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
              delivery(target).state.unstarted.length ||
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
    snapshotSends: () =>
      [...deliveries.values()].flatMap(({ target, owner }) => {
        const sends = owner.snapshot().filter(({ messageID }) =>
          !messageID || !o.prompts?.get(messageID)
        );
        return sends.length ? [{ target, sends }] : [];
      }),
    restoreSend(target, saved, custody) {
      if (saved.entry) session.transcripts?.restoreTarget(target);
      const owner = delivery(target);
      const operation = resumeOperation(target, saved.intent);
      const { prompt, intent, messageID } = saved;
      const result = operation?.result as
        | Promise<import("@otk/protocol").SubmissionReceipt | null>
        | undefined;
      if (
        !prompt || !intent || !messageID || saved.forwarded ||
        saved.phase !== "queued" && !saved.awaitingOutbox
      ) {
        void owner.restore(saved, result, custody);
        return;
      }
      void submitPrompt(target, prompt, {
        saved: { ...saved, intent, messageID },
        custody,
      });
    },
    dispose() {
      releaseOutbox?.();
      for (const { owner } of deliveries.values()) owner.stop();
      deliveries.clear();
      for (const { view } of ledgers.values()) view.stop();
      ledgers.clear();
    },
    activity(target = session.state.selection) {
      if (!target) return { running: false, unstarted: 0 };
      void stopChanges.state.revision;
      return {
        running: working(target),
        unstarted: delivery(target).state.unstarted.length +
          ledger(target).unstarted().length,
        stopping: stopping.has(sessionKey(target.sidecarId, target.sessionID)),
      };
    },
    async stop(target = current.context().selection) {
      const key = sessionKey(target.sidecarId, target.sessionID);
      const currentStop = stopping.get(key);
      if (currentStop) return await currentStop;
      const work = Promise.withResolvers<void>();
      stopping.set(key, work.promise);
      publishStop();
      void (async () => {
        const withdrawing = delivery(target).withdraw();
        const rpc = resources.sidecars.connection(target.sidecarId).rpc;
        const recoverShared = !!(o.recallRecords || o.takeRecalledPrompt);
        let initial: Promise<PromiseSettledResult<void>> | undefined;
        function interruptRunning() {
          if (!initial && (working(target) || recoverShared)) {
            const abort = recoverShared
              ? rpc.call("session.abort", {
                sessionID: target.sessionID,
                recoverOutbox: true,
              }, { owner: target.sessionID })
              : actions.abort(target);
            initial = abort.then(
              () => ({ status: "fulfilled", value: undefined }),
              (reason) => ({ status: "rejected", reason }),
            );
          }
        }
        // Some native RPCs settle only after execution. While waiting for the
        // receipt, interrupt a run as soon as its authoritative evidence arrives.
        const release = resources.inbox(target.sidecarId).entities
          .observeChanges(
            interruptRunning,
          );
        let sends: Awaited<typeof withdrawing>;
        try {
          interruptRunning();
          sends = await withdrawing;
        } finally {
          release();
        }
        const interrupt = await initial;
        if (
          sends.some((send) => send.state === "started") ||
          (sends.some((send) => send.state === "unconfirmed") &&
            working(target))
        ) await actions.abort(target);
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
    submission,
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
      await act(
        { sidecarId: id, sessionID: reply.sessionID },
        () =>
          resources.sidecars.connection(id).rpc.call("permission.reply", reply),
      );
    },
    async question(input) {
      const { selection: target, rpc } = current.context();
      const settled = resources.sidecars.connection(target.sidecarId)
        .attention?.settlement("question", input.requestID);
      const asking =
        session.state.content.questions.find((request) =>
          request.id === input.requestID
        )?.sessionID ?? target.sessionID;
      const options = {
        owner: target.sessionID,
        facts: {
          target: {
            sidecarId: target.sidecarId,
            sessionID: asking,
            label: resources.entry(target.sidecarId, asking)?.title,
          },
        },
      };
      await act(
        target,
        async () => {
          if (input.answers) {
            await rpc.call(
              "question.reply",
              { ...input, answers: input.answers },
              options,
            );
          } else await rpc.call("question.reject", input, options);
          settled?.();
        },
      );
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
