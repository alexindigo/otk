// SPDX-License-Identifier: LGPL-3.0-only
/** The browser's read-only projection of one session's Prompt Ledger, plus its
 * own unacknowledged intents. It owns no delivery state: the ledger's frames
 * and the browser's prompt records are the facts; this feeds the transcript's
 * pending rows and derives each bubble from them. */
import type { OutboxFrame, OutboxItem, UserMessage } from "@otk/protocol";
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
} from "./prompt-view.ts";
import type { ClientIntent } from "./requests.ts";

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
  adopt(item: OutboxItem): void;
  /** The ledger acknowledged this tab's intent: its record speaks now. */
  acknowledged(messageID: string): void;
  /** Show (or update) the browser's own unacknowledged intent; `intent` is
   * the request that carries it, when this tab is sending it now. */
  local(record: LocalPromptRecord, intent?: ClientIntent): void;
  clearLocal(messageID: string): void;
  owns(messageID: string): boolean;
  /** This tab sent the prompt (D87: only it reports the prompt's rejection). */
  submitted(messageID: string): boolean;
  view(messageID: string, text: string): PromptView | undefined;
  run(messageID: string, action: PromptActionKey): void;
  /** Prompts that have not reached native: Stop takes them back. */
  unstarted(): readonly string[];
  readonly revision: number;
  /** Counts this tab's new Sends: the transcript follows the user's own. */
  readonly follow: number;
  subscribe(listener: () => void): () => void;
  stop(): void;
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
  const acting = new Set<string>();
  const recorded = new Set<string>();
  const mine = new Set<string>();
  const binding = (input.factory ?? createState)({ revision: 0, follow: 0 });
  const changed = () => binding.update((value) => value.revision++);
  let transcript: TranscriptOwner | undefined;
  let release: (() => void) | undefined;
  let stopped = false;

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
  /** Project a pending row. A record whose input the ledger already released
   * (it started) never replaces the text on screen. */
  function show(messageID: string, pending: PendingSend): void {
    if (!pending.message.parts.length) return;
    if (!transcript?.projection.committed(messageID)) {
      transcript?.send?.(pending);
    }
  }
  function observe(): void {
    for (const id of [...rows.keys(), ...locals]) {
      const message = transcript?.projection.state.messagesByID[id];
      if (
        message?.role === "user" && transcript?.projection.committed(id) &&
        message.model && !recorded.has(id)
      ) {
        recorded.add(id);
        try {
          input.committed?.(message);
        } catch (cause) {
          console.error("Prompt admission bookkeeping", cause);
        }
      }
    }
  }
  function bind(): void {
    const next = input.transcript();
    if (next === transcript) return;
    release?.();
    transcript = next;
    for (const row of rows.values()) {
      show(row.messageID, entry(row.messageID, row.parts, row.createdAt));
    }
    for (const id of locals) {
      const record = input.localRecord(id);
      if (record) local(record);
    }
    release = next?.subscribe(observe);
  }
  const intents = new Map<string, ClientIntent>();
  function local(record: LocalPromptRecord, intent?: ClientIntent): void {
    bind();
    const id = record.messageID;
    // A Send this tab starts now (it carries its request) moves the view.
    if (intent && !mine.has(id)) {
      binding.update((value) => value.follow++);
    }
    mine.add(id);
    if (intent) intents.set(id, intent);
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
      intent: intents.get(id) ?? { key: id, clientID: "local-prompt" },
    });
    changed();
  }
  function action(messageID: string, run: () => Promise<unknown> | undefined) {
    if (acting.has(messageID)) return;
    const work = run();
    if (!work) return;
    acting.add(messageID);
    changed();
    void work.catch((cause) => input.ports.failed?.(cause)).finally(() => {
      acting.delete(messageID);
      changed();
    });
  }
  return {
    get revision() {
      return binding.state.revision;
    },
    get follow() {
      return binding.state.follow;
    },
    subscribe: binding.subscribe,
    frame(items, settled) {
      bind();
      const ids = new Set(items.map((item) => item.messageID));
      for (const id of [...rows.keys()]) {
        if (ids.has(id)) continue;
        rows.delete(id);
        const final = settled?.find((row) => row.messageID === id)?.state;
        // Recalled input moved back to the composer; it is no longer a bubble.
        if (final?.phase === "withdrawn" && !locals.has(id)) {
          transcript?.cancelSend?.(id);
        }
      }
      for (const item of items) {
        rows.set(item.messageID, item);
        show(item.messageID, entry(item.messageID, item.parts, item.createdAt));
      }
      observe();
      changed();
    },
    adopt(item) {
      bind();
      if (!rows.has(item.messageID)) {
        rows.set(item.messageID, item);
        show(item.messageID, entry(item.messageID, item.parts, item.createdAt));
      }
      changed();
    },
    acknowledged(messageID) {
      // The pending row stays: the ledger's record or native history owns it.
      locals.delete(messageID);
      changed();
    },
    local,
    clearLocal(messageID) {
      locals.delete(messageID);
      if (
        !rows.has(messageID) && !transcript?.projection.committed(messageID)
      ) {
        transcript?.cancelSend?.(messageID);
      }
      changed();
    },
    owns: (messageID) => rows.has(messageID) || locals.has(messageID),
    submitted: (messageID) => mine.has(messageID),
    view(messageID, text) {
      void binding.state.revision;
      const ledger = rows.get(messageID);
      const record = input.localRecord(messageID);
      const local = record && record.phase !== "draft" ? record : undefined;
      if (!ledger && !local) return;
      return promptView({
        ledger,
        local,
        text,
        acting: acting.has(messageID),
        nativeRecall: input.nativeRecall(),
      });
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
    unstarted() {
      void binding.state.revision;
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
    },
    stop() {
      stopped = true;
      release?.();
      release = undefined;
      void stopped;
    },
  };
}
