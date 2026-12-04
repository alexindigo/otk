// SPDX-License-Identifier: LGPL-3.0-only
import {
  isSessionID,
  type OutboxStatus,
  type PromptPart,
  type StorageProbe,
} from "@otk/protocol";
import { type Drafts, recalledPromptDraft } from "./drafts.ts";
import { sessionKey } from "./index.ts";
import type { Selection } from "./session.ts";
import type { ReloadOwner } from "./reload.ts";
import type { LocalPromptRecord, PromptRecord } from "./prompt-record.ts";
import type { ClientIntent } from "./requests.ts";
import type { SessionActions } from "./session-actions.ts";
import type { SavedSend } from "./session-delivery.ts";
import type { PendingSend } from "./pending-send.ts";
import {
  type PersistedOwner,
  reconcilePersistedRecord,
  type StorageLookup,
} from "./storage-reconciliation.ts";

type Lifecycle = ReturnType<SessionActions["snapshotSends"]>;
type DraftRecoveryPort = Pick<Drafts, "pendingSends" | "reconcileSend">;
type LegacyTranscript = { target: Selection; sends: PendingSend[] };

function targetFromKey(key: string): Selection | undefined {
  const separator = key.indexOf("/");
  if (separator < 0) return;
  return {
    sidecarId: key.slice(0, separator),
    sessionID: key.slice(separator + 1),
  };
}

export function createPromptReloadReconciliation(input: {
  snapshot(): readonly PromptRecord[];
  current(id: string): PromptRecord | undefined;
  project(target: Selection, record: LocalPromptRecord): void;
  orphan(target: Selection, record: LocalPromptRecord): void;
  restore(
    target: Selection,
    record: LocalPromptRecord,
    evidence: OutboxStatus | null,
  ): void;
}): PersistedOwner & { read(): void } {
  const staged = new Map<
    string,
    { target: Selection; record: LocalPromptRecord; probe: StorageProbe }
  >();

  function read() {
    for (const record of input.snapshot()) {
      if (record.phase === "merged" || record.orphanSource) continue;
      const target = targetFromKey(record.session);
      const probe = target && promptProbe(target, record.messageID);
      if (!target || !probe || probe.kind !== "prompt") continue;
      staged.set(record.messageID, {
        target,
        record,
        probe: record.phase === "draft"
          ? { kind: "session", sessionID: target.sessionID }
          : { ...probe, kind: "outbox" },
      });
      if (record.phase !== "draft") input.project(target, record);
    }
  }

  function* records() {
    for (const { target, probe } of staged.values()) {
      yield { sidecar: target.sidecarId, probe };
    }
  }

  function reconcile(lookup: StorageLookup, sidecar: string) {
    for (const [id, { target, record, probe }] of staged) {
      if (target.sidecarId !== sidecar) continue;
      if (input.current(id) !== record) {
        staged.delete(id);
        continue;
      }
      const evidence = lookup(probe);
      if (evidence.state === "unavailable") continue;
      if (evidence.state === "orphan") {
        input.orphan(target, record);
        staged.delete(id);
        continue;
      }
      if (record.phase === "draft") {
        staged.delete(id);
        continue;
      }
      const outbox = evidence.state === "current"
        ? evidence.outbox ?? null
        : evidence.state === "settled"
        ? { state: "forwarded" as const }
        : null;
      input.restore(target, record, outbox);
      staged.delete(id);
    }
  }

  return { read, records, reconcile };
}

function promptProbe(
  target: Selection,
  messageID?: string,
): StorageProbe | undefined {
  if (
    isSessionID(target.sessionID) && messageID &&
    /^msg_[a-zA-Z0-9]{20,40}$/.test(messageID)
  ) {
    return { kind: "prompt", sessionID: target.sessionID, messageID };
  }
}

function intentProbe(intent?: ClientIntent): StorageProbe | undefined {
  if (intent) {
    return {
      kind: "intent",
      method: "session.prompt",
      intent: { ...intent, origin: "composer" },
    };
  }
}

function sendDisposition(
  target: Selection,
  send: SavedSend,
  lookup: StorageLookup,
) {
  const probe = promptProbe(target, send.messageID);
  if (!probe) {
    if (!isSessionID(target.sessionID)) {
      return send.forwarded ? "recover" : "restore";
    }
    const owner =
      lookup({ kind: "session", sessionID: target.sessionID }).state;
    if (owner === "unavailable") return "park";
    if (owner === "orphan") return "orphan";
    return send.forwarded ? "recover" : "restore";
  }
  const native = lookup(probe);
  const intent = intentProbe(send.intent);
  const receipt = intent && lookup(intent);
  if (native.state === "current" && native.outbox?.state === "recalled") {
    return "recover";
  }
  if (native.state === "settled" || native.state === "current") {
    return reconcilePersistedRecord({
      forwarded: send.forwarded,
      userInput: true,
    }, native.state);
  }
  if (native.state === "orphan") return "orphan";
  // A receipt is sufficient to retire delivered custody, but a nonterminal
  // request without native evidence cannot reinstall a legacy FIFO blocker.
  if (receipt?.state === "current") return "park";
  if (native.state === "unavailable" && receipt?.state !== "settled") {
    return "park";
  }
  const state = receipt &&
      (receipt.state === "settled" || receipt.state === "refused" ||
        receipt.state === "unknown")
    ? receipt.state
    : native.state;
  return reconcilePersistedRecord({
    forwarded: send.forwarded,
    userInput: true,
  }, state);
}

/** Compatibility inbox for saved sends. These do not become live deliveries until checked. */
export function createReloadSends(input: {
  snapshot: SessionActions["snapshotSends"];
  restore(target: Selection, send: SavedSend): void;
  drafts: DraftRecoveryPort;
  source?(target: Selection): string;
}): ReloadOwner & PersistedOwner & {
  readCaptures(): void;
  transcripts: ReloadOwner;
} {
  let pending: Lifecycle = [];
  let transcripts: readonly LegacyTranscript[] = [];
  let captures = new Map<string, ReturnType<Drafts["pendingSends"]>[number]>();

  function captureID(target: Selection, messageID: string) {
    return JSON.stringify([
      sessionKey(target.sidecarId, target.sessionID),
      messageID,
    ]);
  }

  function readCaptures() {
    captures = new Map(
      input.drafts.pendingSends().map((capture) => [
        JSON.stringify([capture.key, capture.messageID]),
        capture,
      ]),
    );
  }

  function restore(value: unknown) {
    pending = value as Lifecycle;
  }

  function snapshot(): Lifecycle {
    // Keep unchecked bytes (including attachments), but never expose them as a
    // sending row. Live deliveries have a separate, feature-owned snapshot.
    return [...pending, ...input.snapshot()];
  }

  function* records() {
    for (const { target, sends } of candidates()) {
      for (const send of sends) {
        const prompt = promptProbe(target, send.messageID);
        const intent = intentProbe(send.intent);
        if (prompt) yield { sidecar: target.sidecarId, probe: prompt };
        if (intent) yield { sidecar: target.sidecarId, probe: intent };
        if (!prompt && isSessionID(target.sessionID)) {
          const probe = {
            kind: "session" as const,
            sessionID: target.sessionID,
          };
          yield { sidecar: target.sidecarId, probe };
        }
      }
    }
  }

  function candidates(): Lifecycle {
    const covered = new Set(
      pending.flatMap(({ target, sends }) =>
        sends.flatMap(({ messageID }) =>
          messageID ? [captureID(target, messageID)] : []
        )
      ),
    );
    return [
      ...pending,
      ...transcripts.map(({ target, sends }) => ({
        target,
        sends: sends.flatMap((entry): SavedSend[] => {
          const messageID = entry.message.id;
          if (covered.has(captureID(target, messageID))) return [];
          covered.add(captureID(target, messageID));
          return [{
            id: entry.intent.key,
            messageID,
            intent: entry.intent,
            entry,
            forwarded: entry.dispatched !== false,
            attempted: entry.dispatched !== false,
            phase: "unconfirmed",
          }];
        }),
      })),
      ...[...captures].flatMap(([id, capture]) => {
        const target = targetFromKey(capture.key);
        if (!target || covered.has(id)) return [];
        const send: SavedSend = {
          id: capture.intent?.key ?? capture.messageID,
          messageID: capture.messageID,
          intent: capture.intent,
          phase: "unconfirmed",
          forwarded: true,
          attempted: true,
        };
        return [{ target, sends: [send] }];
      }),
    ];
  }

  function reconcile(lookup: StorageLookup, sidecar: string) {
    const keep: Lifecycle[number][] = [];
    const retire = new Set<string>();
    for (const row of candidates()) {
      const { target, sends } = row;
      if (target.sidecarId !== sidecar) {
        // A standalone capture already has its own durable copy in Drafts.
        if (pending.includes(row)) keep.push(row);
        continue;
      }
      const unchecked: SavedSend[] = [];
      for (const send of sends) {
        const result = sendDisposition(target, send, lookup);
        const id = send.messageID;
        const capture = id ? captureID(target, id) : undefined;
        if (result === "park") {
          if (pending.includes(row)) unchecked.push(send);
          continue;
        }
        if (capture) captures.delete(capture);
        if (capture) retire.add(capture);
        if (result === "restore" && !send.entry) {
          input.restore(target, send);
        } else if (id || result === "orphan" || result === "recover") {
          input.drafts.reconcileSend(
            sessionKey(target.sidecarId, target.sessionID),
            id ?? send.id,
            result === "orphan"
              ? { source: input.source?.(target) ?? "a removed server" }
              : result === "recover" || result === "restore"
              ? "recover"
              : "settled",
            sendDraft(send),
          );
        }
      }
      if (unchecked.length) keep.push({ target, sends: unchecked });
    }
    pending = keep;
    transcripts = transcripts.flatMap(({ target, sends }) => {
      const remaining = sends.filter(({ message }) =>
        !retire.has(captureID(target, message.id))
      );
      return remaining.length ? [{ target, sends: remaining }] : [];
    });
  }

  return {
    restore,
    snapshot,
    records,
    reconcile,
    readCaptures,
    transcripts: {
      snapshot: () => transcripts,
      restore(value) {
        transcripts = value as readonly LegacyTranscript[];
      },
    },
  };
}

function sendDraft(send: SavedSend) {
  if (send.prompt) return recalledPromptDraft([send.prompt], new Set());
  if (!send.entry) return;
  const { message } = send.entry;
  const parts = message.parts.flatMap((part): PromptPart[] => {
    if (part.kind === "text") {
      const text = part.blocks.flatMap((block) =>
        block.b === "paragraph"
          ? block.inline.flatMap((inline) =>
            inline.i === "text" ? [inline.text] : []
          )
          : []
      ).join("\n");
      return text ? [{ kind: "text", text }] : [];
    }
    if (part.kind === "agent") return [{ kind: "agent", name: part.name }];
    if (part.kind === "file" && part.path) {
      return [{
        kind: "file",
        source: "path",
        path: part.path,
        label: part.name,
      }];
    }
    const prefix = part.kind === "file" ? `data:${part.mime};base64,` : "";
    if (part.kind === "file" && part.url?.startsWith(prefix)) {
      return [{
        kind: "file",
        source: "upload",
        name: part.name,
        mime: part.mime,
        dataBase64: part.url.slice(prefix.length),
      }];
    }
    return [];
  });
  return recalledPromptDraft([{ parts }], new Set());
}
