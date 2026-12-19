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
  type PromptChoices,
  resolveSessionSelectionContext,
} from "./prompt-selection.ts";

export interface PromptLedgerPorts {
  recall(messageID: string): Promise<unknown>;
  check(messageID: string): Promise<unknown>;
  consent(messageID: string, boundary: string): Promise<unknown>;
  resend(messageID: string): Promise<unknown>;
  /** The browser-held intent that never reached OTK. */
  edit(messageID: string): void;
  sendLocalAgain(messageID: string): Promise<unknown> | undefined;
  failed?(cause: unknown): void;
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
  subscribe(listener: () => void): () => void;
  stop(): void;
}

function pendingPromptSelection(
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

function selectionConfirmed(
  applied: PromptSelection | undefined,
  pending: PromptSelection,
): boolean {
  return !!applied &&
    (pending.agent === undefined || applied.agent === pending.agent) &&
    (pending.model === undefined ||
      sameModelRef(applied.model, pending.model)) &&
    (!Object.hasOwn(pending, "variant") || applied.variant === pending.variant);
}

function selectionSettled(state: LedgerState): boolean {
  return state.phase === "withdrawn" || state.phase === "settled" ||
    state.phase === "unknown" ||
    state.phase === "started" && state.evidence === "adapter-completed";
}

export function createPromptLedgerView(input: {
  target: Selection;
  transcript(): TranscriptOwner | undefined;
  localRecord(messageID: string): LocalPromptRecord | undefined;
  /** The adapter can cancel an exact native pending input. */
  nativeRecall(): boolean;
  ports: PromptLedgerPorts;
  /** Model selection bookkeeping for a prompt of ours that native recorded. */
  committed?(message: UserMessage): void;
  factory?: StateFactory;
}): PromptLedgerView {
  const rows = new Map<string, OutboxItem>();
  const locals = new Set<string>();
  // A receipt transfers custody, but its state is from the write. A later
  // frame can already have removed that row while this tab is still sending.
  const retiredBeforeReceipt = new Set<string>();
  const acting = new Set<string>();
  const mine = new Set<string>();
  // Acknowledging local input or removing a display row does not finish
  // recency bookkeeping. Only the matching native history can do that.
  const awaitingModel = new Set<string>();
  const rejections = new Map<string, string>();
  const pendingSelections = new Map<string, PromptSelection>();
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
      [...rows.values()].filter(({ state }) =>
        state.phase === "admitted" || state.phase === "waiting"
      ).map(({ messageID }) => messageID),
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
  function observe(): void {
    confirmSelection();
    for (const id of awaitingModel) {
      const message = transcript?.projection.state.messagesByID[id];
      if (
        message?.role === "user" && !message.inbox && message.model &&
        message.sessionID === input.target.sessionID &&
        transcript?.projection.committed(id)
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

  function confirmSelection(): void {
    if (!pendingSelections.size || !transcript) return;
    const { latestPrompt, info } = transcript.state;
    const applied = resolveSessionSelectionContext(
      latestPrompt,
      info?.selection,
    );
    let changed = false;
    for (const [id, pending] of pendingSelections) {
      // The current selection cannot confirm a later Send while an earlier
      // one is still waiting. A confirmed prompt can also advance past older
      // records that were no longer resident when this transcript caught up.
      if (
        !(latestPrompt && pendingSelections.has(latestPrompt.id)) &&
        !selectionConfirmed(applied, pending)
      ) {
        break;
      }
      pendingSelections.delete(id);
      changed = true;
    }
    if (changed) publishSelection();
  }

  function settleSelection(id: string, state: LedgerState): void {
    if (selectionSettled(state) && pendingSelections.delete(id)) {
      publishSelection();
    }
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
  function rememberRetirement(messageID: string): void {
    if (input.localRecord(messageID)?.phase === "sending") {
      retiredBeforeReceipt.add(messageID);
    }
  }
  function forgetLocal(messageID: string): void {
    locals.delete(messageID);
    retiredBeforeReceipt.delete(messageID);
  }
  function adopt(item: OutboxItem, selection?: PromptChoices): void {
    bind();
    const state = rows.get(item.messageID)?.state ?? item.state;
    const pending = selection && pendingPromptSelection(selection);
    if (
      pending && !selectionSettled(state) &&
      !retiredBeforeReceipt.has(item.messageID)
    ) {
      pendingSelections.set(item.messageID, pending);
      confirmSelection();
      if (pendingSelections.has(item.messageID)) publishSelection();
    }
    const id = item.messageID;
    // An RPC result only fills in a row until the live projection speaks.
    if (!rows.has(id) && !retiredBeforeReceipt.has(id)) updateRow(item);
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
      for (const row of settled ?? []) {
        rememberRetirement(row.messageID);
        settleSelection(row.messageID, row.state);
      }
      for (const id of [...rows.keys()]) {
        if (ids.has(id)) continue;
        rememberRetirement(id);
        rows.delete(id);
        touched.push(id);
        const final = settled?.find((row) => row.messageID === id)?.state;
        // Recalled input moved back to the composer; it is no longer a bubble.
        if (final?.phase === "withdrawn") {
          awaitingModel.delete(id);
          if (!locals.has(id)) transcript?.cancelSend?.(id);
        }
      }
      for (const item of items) {
        if (updateRow(item)) touched.push(item.messageID);
        settleSelection(item.messageID, item.state);
      }
      observe();
      changed(touched);
    },
    adopt,
    pendingSelection: () => binding.state.pendingSelection,
    acknowledged(messageID) {
      // The pending row stays: the ledger's record or native history owns it.
      forgetLocal(messageID);
      changed([messageID]);
    },
    local,
    clearLocal(messageID) {
      forgetLocal(messageID);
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
      const previous = views.get(messageID);
      if (
        previous && previous.source.ledger === ledger &&
        previous.source.local?.phase === local?.phase &&
        previous.source.local?.reason === local?.reason &&
        previous.source.text === text && previous.source.acting === actingNow &&
        previous.source.nativeRecall === nativeRecall
      ) return previous.value;
      const source = {
        ledger,
        local: local && { phase: local.phase, reason: local.reason },
        text,
        acting: actingNow,
        nativeRecall,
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
          else ports.edit(messageID);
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
    stop() {
      stopped = true;
      release?.();
      release = undefined;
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
