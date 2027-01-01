// SPDX-License-Identifier: LGPL-3.0-only
/** The browser's read-only projection of one session's Prompt Ledger, plus its
 * own unacknowledged intents. It owns no delivery state: the ledger's frames
 * and the browser's prompt records are the facts; this feeds the transcript's
 * pending rows and derives each bubble from them. */
import {
  coreRequestMetadata,
  type LedgerState,
  type OutboxFrame,
  type OutboxItem,
  type PromptSelection,
  type PublicFailure,
  sameModelRef,
  type UserMessage,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { pendingMessage, type PendingSend } from "./pending-send.ts";
import type { LocalPromptRecord } from "./prompt-record.ts";
import { serialize } from "./draft-content.ts";
import type { TranscriptOwner } from "./transcript.ts";
import type { Selection } from "./session.ts";
import {
  type PromptActionKey,
  type PromptView,
  promptView,
  type PromptViewSource,
} from "./prompt-view.ts";
import type { ClientIntent } from "./requests.ts";
import {
  appliedSessionSelection,
  type PromptChoices,
} from "./prompt-selection.ts";
import { listsQueue } from "./acquired-range.ts";

export interface PromptLedgerPorts {
  cancelLocal?(messageID: string): Promise<unknown> | void;
  recall(messageID: string): Promise<unknown>;
  check(messageID: string): Promise<unknown>;
  consent(messageID: string, boundary: string): Promise<unknown>;
  resend(messageID: string): Promise<unknown>;
  /** The browser-held intent that never reached OTK. */
  edit(messageID: string): void;
  sendLocalAgain(messageID: string): Promise<unknown> | undefined;
  failed?(cause: unknown): void;
}

export function isUnstartedOutboxItem(
  item: Pick<OutboxItem, "state" | "recallable">,
): boolean {
  const { state } = item;
  return state.phase === "admitted" || state.phase === "waiting" ||
    state.phase === "handed" && state.evidence === "in-flight" ||
    state.phase === "accepted" && item.recallable === true;
}

export interface PromptLedgerView {
  /** Apply one ledger frame for this session. */
  frame(items: readonly OutboxItem[], settled?: OutboxFrame["settled"]): void;
  /** Show a ledger record learned outside a frame (reload evidence). */
  adopt(item: OutboxItem, selection?: PromptChoices): void;
  /** Display only: the fields this tab has handed to the ledger for this session. */
  pendingSelection(): PromptSelection | undefined;
  /** The ledger acknowledged this tab's intent: its record speaks now. */
  acknowledged(messageID: string): void;
  /** Show (or update) the browser's own unacknowledged intent; `intent` is
   * the request that carries it, when this tab is sending it now. */
  local(record: LocalPromptRecord, intent?: ClientIntent): void;
  clearLocal(messageID: string): void;
  owns(messageID: string): boolean;
  /** This tab sent the prompt (D87: only it reports the prompt's rejection). */
  submitted(messageID: string): boolean;
  /** The ledger rejected a record: its bubble shows the failure. */
  rejected(messageID: string, failure: PublicFailure): void;
  /** A failure one of this session's bubbles shows; no other outlet repeats
   * it (moved here from the legacy delivery owner, D113). */
  ownsFailure(diagnosticID: string): boolean;
  view(messageID: string, text: string): PromptView | undefined;
  run(messageID: string, action: PromptActionKey): void;
  /** Prompts that have not reached native: Stop takes them back. */
  unstarted(): readonly string[];
  /** Commands and shell commands native is running now (handed over, not
   * yet answered): the composer's Stop face and its progress read these. */
  running(): readonly string[];
  readonly revision: number;
  /** Counts this tab's new Sends: the transcript follows the user's own. */
  readonly follow: number;
  /** Rebind to the current transcript owner outside Solid reads/renders. */
  syncTranscript(): void;
  subscribe(listener: () => void): () => void;
  stop(): void;
}

export function pendingPromptSelection(
  input: PromptChoices,
): PromptSelection | undefined {
  const { agent, model, variant, selectionEdits } = input;
  if (!selectionEdits?.length) return;
  return {
    ...(selectionEdits.includes("agent") ? { agent } : {}),
    ...(selectionEdits.includes("model") ? { model } : {}),
    ...(selectionEdits.includes("variant") ? { variant } : {}),
  };
}

/** Every edited field shows in the applied selection. Message identity is
 * never evidence: a prompt's echo can carry a historical annotation. An
 * explicit Default is native's to resolve, so once native has the prompt any
 * variant it applied to that model is the Default's outcome. */
export function selectionConfirmed(
  applied: PromptSelection | undefined,
  pending: PromptSelection,
  delivered = false,
): boolean {
  return !!applied &&
    (pending.agent === undefined || applied.agent === pending.agent) &&
    (pending.model === undefined ||
      sameModelRef(applied.model, pending.model)) &&
    (!Object.hasOwn(pending, "variant") ||
      applied.variant === pending.variant ||
      delivered && pending.variant === undefined);
}

/** The Send itself did not happen: its selection intent ends with it. */
export function selectionFailed(state: LedgerState): boolean {
  return state.phase === "withdrawn" ||
    state.phase === "settled" && state.result === "failed";
}

/** Native has the prompt, so the selection it asked for was applied first. */
export function selectionApplied(state: LedgerState | undefined): boolean {
  return state?.phase === "accepted" || state?.phase === "started" ||
    state?.phase === "settled" && state.result === "ok";
}

/** The waiting Sends, in Send order, whose selection the applied selection
 * now shows. A later Send passes an earlier waiting one only once native has
 * its prompt: native applied the earlier choices before it. */
export function confirmedSelections(
  pending: readonly (readonly [string, PromptSelection])[],
  applied: PromptSelection | undefined,
  delivered: (messageID: string) => boolean,
): string[] {
  let retired = 0;
  for (const [index, [messageID, selection]] of pending.entries()) {
    const arrived = delivered(messageID);
    if (!selectionConfirmed(applied, selection, arrived)) continue;
    if (index === retired || arrived) retired = index + 1;
  }
  return pending.slice(0, retired).map(([messageID]) => messageID);
}

export interface RetiredSendCheck {
  /** Final ledger state reported by `settled`, if any. */
  final?: LedgerState;
  /** Latest transcript newest-page revision (`headRevision ?? 0`). */
  headRevision: number;
  /** `headRevision` when this row was last seen in the outbox (or retired). */
  sinceHeadRevision: number;
  /** Whether the transcript's newest page listed the native queue. */
  queueListed: boolean;
}

/** Decide whether a prompt retired from the ledger can no longer wait for a
 * live native message handoff and must cancel its uncommitted pending row. */
export function shouldCancelRetiredSend(input: RetiredSendCheck): boolean {
  const { final, headRevision, sinceHeadRevision, queueListed } = input;
  if (
    final?.phase === "withdrawn" ||
    final?.phase === "settled" && final.result === "failed"
  ) return true;
  if (headRevision <= sinceHeadRevision) return false;
  if (
    final?.phase === "started" ||
    final?.phase === "settled" && final.result === "ok"
  ) return true;
  return queueListed;
}

export function createPromptLedgerView(input: {
  target: Selection;
  transcript(): TranscriptOwner | undefined;
  localRecord(messageID: string): LocalPromptRecord | undefined;
  /** The adapter can cancel an exact native pending input. */
  nativeRecall(): boolean;
  /** True when the session is currently idle. */
  sessionIdle?(): boolean;
  ports: PromptLedgerPorts;
  /** Model selection bookkeeping for a prompt of ours that native recorded. */
  committed?(message: UserMessage): void;
  factory?: StateFactory;
}): PromptLedgerView {
  const rows = new Map<string, OutboxItem>();
  const rowHead = new Map<string, number>();
  const observedInboxDelivery = new Map<string, string | undefined>();
  const retiredAwaitingNative = new Map<
    string,
    { final?: LedgerState; sinceHeadRevision: number }
  >();
  const locals = new Set<string>();
  // A receipt transfers custody, but its state is from the write. A later
  // frame can already have removed that row while this tab is still sending.
  const retiredBeforeReceipt = new Map<string, LedgerState | undefined>();
  const acting = new Set<string>();
  const mine = new Set<string>();
  // Acknowledging local input or removing a display row does not finish
  // recency bookkeeping. Only the matching native history can do that.
  const awaitingModel = new Set<string>();
  const rejections = new Map<string, string>();
  const pendingSelections = new Map<string, PromptSelection>();
  // Sends whose selection intent is over: confirmed, or the Send failed. A
  // later frame or receipt for one never shows its choices again.
  const selectionsDone = new Set<string>();
  // Row readers and the composer observe different facts. A delivery label
  // update must not wake other bubbles or republish the Stop membership.
  const binding = (input.factory ?? createState)({
    revision: 0,
    follow: 0,
    byID: Object.create(null) as Record<string, number>,
    unstarted: [] as readonly string[],
    running: [] as readonly string[],
    pendingSelection: undefined as PromptSelection | undefined,
  });
  const views = new Map<
    string,
    { source: PromptViewSource; value: PromptView }
  >();
  let transcript: TranscriptOwner | undefined;
  let release: (() => void) | undefined;
  let stopped = false;

  function unstartedIDs(): string[] {
    const ids = new Set(
      [...rows.values()].filter(isUnstartedOutboxItem).map(({ messageID }) =>
        messageID
      ),
    );
    // This tab's Send the ledger has not acknowledged yet.
    for (const id of locals) {
      if (input.localRecord(id)?.phase === "sending") ids.add(id);
    }
    return [...ids];
  }
  function changed(ids: readonly string[]): void {
    if (!ids.length) return;
    const next = unstartedIDs();
    const running = runningCommands(rows.values());
    binding.update((value) => {
      value.revision++;
      for (const id of ids) {
        if (rows.has(id) || locals.has(id) || acting.has(id)) {
          value.byID[id] = value.revision;
        } else {
          delete value.byID[id];
          views.delete(id);
        }
      }
      if (
        next.length !== value.unstarted.length ||
        next.some((id, index) => id !== value.unstarted[index])
      ) {
        value.unstarted = next;
      }
      if (
        running.length !== value.running.length ||
        running.some((id, index) => id !== value.running[index])
      ) {
        value.running = running;
      }
    });
  }

  function entry(
    messageID: string,
    parts: OutboxItem["parts"],
    created: number | undefined,
    failed = false,
  ): PendingSend {
    const message = pendingMessage(messageID, input.target.sessionID, parts);
    return {
      intent: transcript?.projection.entry(messageID)?.send?.intent ?? {
        key: messageID,
        clientID: "outbox",
      },
      phase: failed ? "failed" : "pending",
      message: created === undefined
        ? message
        : { ...message, time: { created } },
    };
  }
  /** Project a record's pending row, unless native's own message is its
   * bubble (D119): then a row still on screen is withdrawn. */
  function project(item: OutboxItem): void {
    if (item.nativeBubble) {
      if (!transcript?.projection.committed(item.messageID)) {
        transcript?.cancelSend?.(item.messageID);
      }
      return;
    }
    show(item.messageID, entry(item.messageID, item.parts, item.createdAt));
  }
  /** Project a pending row. A record whose input the ledger already released
   * (it started) never replaces the text on screen. */
  function show(messageID: string, pending: PendingSend): void {
    if (!pending.message.parts.length) return;
    if (!transcript?.projection.committed(messageID)) {
      transcript?.send?.(pending);
    }
  }
  function updateRow(item: OutboxItem): boolean {
    const id = item.messageID;
    const previous = rows.get(id);
    const same = previous === item ||
      JSON.stringify(previous) === JSON.stringify(item);
    if (!same) rows.set(id, item);
    // D119: native's own record is this record's bubble.
    if (item.nativeBubble) {
      project(item);
      return !same;
    }
    if (
      !transcript?.projection.entry(id)?.send ||
      (!same && (previous?.createdAt !== item.createdAt ||
        JSON.stringify(previous?.parts) !== JSON.stringify(item.parts)))
    ) show(id, entry(id, item.parts, item.createdAt));
    return !same;
  }
  function transcriptHeadRevision(): number {
    return transcript?.state.headRevision ?? 0;
  }
  function queueListed(): boolean {
    const info = transcript?.state.info;
    return !info || listsQueue(info);
  }
  function retireOrphanedSends(): void {
    if (!retiredAwaitingNative.size) return;
    const headRevision = transcriptHeadRevision();
    const listed = queueListed();
    for (const [id, retired] of [...retiredAwaitingNative]) {
      if (rows.has(id) || transcript?.projection.committed(id)) {
        retiredAwaitingNative.delete(id);
        continue;
      }
      if (locals.has(id)) continue;
      if (
        shouldCancelRetiredSend({
          final: retired.final,
          headRevision,
          sinceHeadRevision: retired.sinceHeadRevision,
          queueListed: listed,
        })
      ) {
        retiredAwaitingNative.delete(id);
        awaitingModel.delete(id);
        transcript?.cancelSend?.(id);
      }
    }
  }
  function observe(): void {
    retireOrphanedSends();
    confirmSelection();
    const currentTranscript = transcript ?? input.transcript();
    const deliveryChanged: string[] = [];
    for (const id of rows.keys()) {
      const msg = currentTranscript?.projection.state.messagesByID[id];
      const nextDelivery = msg?.role === "user"
        ? msg.inbox?.delivery
        : undefined;
      if (observedInboxDelivery.get(id) !== nextDelivery) {
        observedInboxDelivery.set(id, nextDelivery);
        deliveryChanged.push(id);
      }
    }
    if (deliveryChanged.length) changed(deliveryChanged);
    for (const id of awaitingModel) {
      const message = currentTranscript?.projection.state.messagesByID[id];
      if (
        message?.role === "user" && !message.inbox && message.model &&
        message.sessionID === input.target.sessionID &&
        currentTranscript?.projection.committed(id)
      ) {
        awaitingModel.delete(id);
        try {
          input.committed?.(message);
        } catch (cause) {
          console.error("Prompt admission bookkeeping", cause);
        }
      }
    }
  }
  function publishSelection(): void {
    const pending = pendingSelections.size
      ? Object.assign({}, ...pendingSelections.values())
      : undefined;
    binding.update((value) => value.pendingSelection = pending);
  }

  function delivered(messageID: string): boolean {
    return selectionApplied(
      rows.get(messageID)?.state ?? retiredBeforeReceipt.get(messageID),
    ) || !!transcript?.projection.committed(messageID);
  }
  function confirmSelection(): void {
    if (!pendingSelections.size || !transcript) return;
    const { latestPrompt, info } = transcript.state;
    const retired = confirmedSelections(
      [...pendingSelections],
      appliedSessionSelection(latestPrompt, info?.selection),
      delivered,
    );
    for (const id of retired) {
      pendingSelections.delete(id);
      selectionsDone.add(id);
    }
    if (retired.length) publishSelection();
  }
  /** Show a Send's edited choices until native confirms them, from this
   * tab's receipt or from the ledger's record (reload, another tab). */
  function trackSelection(
    messageID: string,
    choices: PromptChoices | undefined,
    state: LedgerState,
  ): boolean {
    const pending = choices && pendingPromptSelection(choices);
    if (
      !pending || selectionsDone.has(messageID) || selectionFailed(state) ||
      pendingSelections.has(messageID)
    ) return false;
    pendingSelections.set(messageID, pending);
    return true;
  }
  function endSelection(id: string): void {
    selectionsDone.add(id);
    if (pendingSelections.delete(id)) publishSelection();
  }
  function settleSelection(id: string, state: LedgerState): void {
    if (selectionFailed(state)) endSelection(id);
  }
  function bind(): void {
    const next = input.transcript();
    if (next === transcript) return;
    release?.();
    transcript = next;
    for (const row of rows.values()) project(row);
    for (const id of locals) {
      const record = input.localRecord(id);
      if (record) local(record);
    }
    release = next?.subscribe(observe);
    const deliveryChanged: string[] = [];
    for (const id of rows.keys()) {
      const msg = next?.projection.state.messagesByID[id];
      const nextDelivery = msg?.role === "user"
        ? msg.inbox?.delivery
        : undefined;
      if (observedInboxDelivery.get(id) !== nextDelivery) {
        observedInboxDelivery.set(id, nextDelivery);
        deliveryChanged.push(id);
      }
    }
    if (deliveryChanged.length) changed(deliveryChanged);
  }
  const intents = new Map<string, ClientIntent>();
  function trackSubmitted(record: LocalPromptRecord, intent?: ClientIntent) {
    const id = record.messageID;
    // Rebinding can project the same local record again. Only the first
    // observation or a new Send after recall starts a bookkeeping obligation.
    if (
      input.committed && record.phase === "sending" &&
      (!mine.has(id) || (intent && intents.get(id)?.key !== intent.key))
    ) awaitingModel.add(id);
    mine.add(id);
    if (intent) intents.set(id, intent);
  }
  function local(record: LocalPromptRecord, intent?: ClientIntent): void {
    bind();
    const id = record.messageID;
    retiredAwaitingNative.delete(id);
    // A Send this tab starts now (it carries its request) moves the view.
    if (intent && !mine.has(id)) {
      binding.update((value) => value.follow++);
    }
    trackSubmitted(record, intent);
    observe();
    if (rows.has(id) || transcript?.projection.committed(id)) return;
    locals.add(id);
    // The browser's prompt record owns this text; the row is its projection.
    show(id, {
      ...entry(
        id,
        serialize(record.content),
        undefined,
        record.phase === "not-sent",
      ),
      // One bubble per message: a Send shown before (restored, or handed
      // over again by the pump under a new request) keeps its row's key.
      intent: transcript?.projection.entry(id)?.send?.intent ??
        intents.get(id) ?? { key: id, clientID: "local-prompt" },
    });
    changed([id]);
  }
  function action(messageID: string, run: () => Promise<unknown> | undefined) {
    if (acting.has(messageID)) return;
    const work = run();
    if (!work) return;
    acting.add(messageID);
    changed([messageID]);
    void work.catch((cause) => input.ports.failed?.(cause)).finally(() => {
      acting.delete(messageID);
      changed([messageID]);
    });
  }
  function rememberRetirement(messageID: string, state?: LedgerState): void {
    if (input.localRecord(messageID)?.phase === "sending") {
      retiredBeforeReceipt.set(messageID, state);
    }
  }
  function forgetLocal(messageID: string): void {
    locals.delete(messageID);
    retiredBeforeReceipt.delete(messageID);
  }
  function adopt(item: OutboxItem, selection?: PromptChoices): void {
    bind();
    // A row the ledger already retired (native promoted it before this
    // receipt) still waits for native to show its selection.
    const state = rows.get(item.messageID)?.state ??
      retiredBeforeReceipt.get(item.messageID) ?? item.state;
    if (trackSelection(item.messageID, selection ?? item.selection, state)) {
      confirmSelection();
      if (pendingSelections.has(item.messageID)) publishSelection();
    }
    const id = item.messageID;
    // An RPC result only fills in a row until the live projection speaks.
    if (!rows.has(id) && !retiredBeforeReceipt.has(id)) {
      retiredAwaitingNative.delete(id);
      rowHead.set(id, transcriptHeadRevision());
      updateRow(item);
    }
    changed([id]);
  }
  return {
    get revision() {
      return binding.state.revision;
    },
    get follow() {
      return binding.state.follow;
    },
    subscribe: binding.subscribe,
    rejected(messageID, failure) {
      endSelection(messageID);
      if (rejections.get(messageID) === failure.diagnosticID) return;
      rejections.set(messageID, failure.diagnosticID);
      changed([messageID]);
    },
    ownsFailure(diagnosticID) {
      void binding.state.revision;
      return [...rejections.values()].includes(diagnosticID);
    },
    frame(items, settled) {
      bind();
      const ids = new Set(items.map((item) => item.messageID));
      const touched: string[] = [];
      const currentHead = transcriptHeadRevision();
      for (const row of settled ?? []) {
        rememberRetirement(row.messageID, row.state);
        settleSelection(row.messageID, row.state);
      }
      for (const id of [...rows.keys()]) {
        if (ids.has(id)) continue;
        const final = settled?.find((row) => row.messageID === id)?.state;
        const sinceHeadRevision = final === undefined
          ? (rowHead.get(id) ?? currentHead)
          : currentHead;
        rememberRetirement(id, final ?? rows.get(id)?.state);
        rows.delete(id);
        rowHead.delete(id);
        observedInboxDelivery.delete(id);
        touched.push(id);
        if (
          final?.phase === "withdrawn" ||
          final?.phase === "settled" && final.result === "failed"
        ) {
          awaitingModel.delete(id);
        }
        if (!transcript?.projection.committed(id)) {
          retiredAwaitingNative.set(id, { final, sinceHeadRevision });
        }
      }
      let tracked = false;
      for (const item of items) {
        retiredAwaitingNative.delete(item.messageID);
        rowHead.set(item.messageID, currentHead);
        if (updateRow(item)) touched.push(item.messageID);
        settleSelection(item.messageID, item.state);
        if (trackSelection(item.messageID, item.selection, item.state)) {
          tracked = true;
        }
      }
      if (tracked) publishSelection();
      observe();
      changed(touched);
    },
    adopt,
    pendingSelection: () => binding.state.pendingSelection,
    acknowledged(messageID) {
      // The pending row stays: the ledger's record or native history owns it.
      forgetLocal(messageID);
      observe();
      changed([messageID]);
    },
    local,
    clearLocal(messageID) {
      forgetLocal(messageID);
      retiredAwaitingNative.delete(messageID);
      if (
        !rows.has(messageID) && !transcript?.projection.committed(messageID)
      ) {
        transcript?.cancelSend?.(messageID);
      }
      changed([messageID]);
    },
    owns: (messageID) => rows.has(messageID) || locals.has(messageID),
    submitted: (messageID) => mine.has(messageID),
    view(messageID, text) {
      void binding.state.byID[messageID];
      const ledger = rows.get(messageID);
      const record = input.localRecord(messageID);
      const local = record && record.phase !== "draft" ? record : undefined;
      if (!ledger && !local) {
        views.delete(messageID);
        return;
      }
      const actingNow = acting.has(messageID);
      const nativeRecall = input.nativeRecall();
      const currentTranscript = input.transcript();
      const liveMessage = currentTranscript?.projection.state
        .messagesByID[messageID];
      const nativeInbox = liveMessage?.role === "user"
        ? liveMessage.inbox
        : undefined;
      const sessionIdle = input.sessionIdle?.();
      const previous = views.get(messageID);
      if (
        previous && previous.source.ledger === ledger &&
        previous.source.local?.phase === local?.phase &&
        previous.source.local?.reason === local?.reason &&
        previous.source.text === text && previous.source.acting === actingNow &&
        previous.source.nativeRecall === nativeRecall &&
        previous.source.sessionIdle === sessionIdle &&
        previous.source.nativeInbox?.delivery === nativeInbox?.delivery
      ) return previous.value;
      const source: PromptViewSource = {
        ledger,
        local: local && { phase: local.phase, reason: local.reason },
        text,
        acting: actingNow,
        nativeRecall,
        sessionIdle,
        nativeInbox,
      };
      const value = promptView(source);
      views.set(messageID, { source, value });
      return value;
    },
    run(messageID, key) {
      const row = rows.get(messageID);
      const ports = input.ports;
      switch (key) {
        case "recall":
        case "recoverDraft":
          if (row) action(messageID, () => ports.recall(messageID));
          else if (
            input.localRecord(messageID)?.phase === "sending" &&
            ports.cancelLocal
          ) {
            action(
              messageID,
              () => Promise.resolve(ports.cancelLocal!(messageID)),
            );
          } else ports.edit(messageID);
          return;
        case "checkSend":
          action(messageID, () => ports.check(messageID));
          return;
        case "sendAgain":
          action(
            messageID,
            () =>
              row ? ports.resend(messageID) : ports.sendLocalAgain(messageID),
          );
          return;
        case "sendAnyway":
          if (row?.consentBoundary) {
            const boundary = row.consentBoundary;
            action(messageID, () => ports.consent(messageID, boundary));
          }
          return;
        default:
          return;
      }
    },
    running() {
      return binding.state.running;
    },
    unstarted() {
      return binding.state.unstarted;
    },
    syncTranscript() {
      bind();
    },
    stop() {
      stopped = true;
      release?.();
      release = undefined;
      rowHead.clear();
      observedInboxDelivery.clear();
      retiredAwaitingNative.clear();
      void stopped;
    },
  };
}

/** The command and shell records whose handoff is in flight: native is
 * running them, and the composer offers Stop. */
export function runningCommands(items: Iterable<OutboxItem>): string[] {
  return [...items].filter((item) =>
    (item.kind === "command" || item.kind === "shell") &&
    item.state.phase === "handed"
  ).map(({ messageID }) => messageID);
}

/** The composer's progress for a running command, worded as its request
 * always was. */
export function commandProgress(
  view: Pick<PromptLedgerView, "running"> | undefined,
): string | undefined {
  return view?.running().length
    ? coreRequestMetadata["session.command"].pending
    : undefined;
}
