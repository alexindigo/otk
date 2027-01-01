// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  ascendingID,
  isSessionID,
  type StorageProbe,
  type StorageReconcileState,
} from "@otk/protocol";
import type { Chip, Draft } from "./drafts.ts";
import { serialize } from "./draft-content.ts";
import type { Selection } from "./session.ts";
import type {
  PersistedOwner,
  StorageLookup,
} from "./storage-reconciliation.ts";

interface PromptIdentity {
  messageID: string;
  session: string;
  /** Storage and upload namespace; unchanged when recovery moves the record. */
  retainedFrom?: string;
}
export interface LocalPromptRecord extends PromptIdentity {
  phase:
    | "draft"
    | "sending"
    | "not-sent"
    | "rejected"
    | "uncertain"
    | "recalling";
  content: Draft;
  /** A command or shell command's exact input, for Send again; a prompt's
   * input is its content. */
  input?: import("@otk/protocol").ComposerInput;
  orphanSource?: string;
  reason?: string;
  afterRecall?: string;
  /** The exact ledger request, sealed before it went on the wire, so the
   * pending pump resends the same bytes under the same identity (addendum 6).
   * A prompt's parts are its content; they are not stored twice. */
  envelope?: SendEnvelope;
  /** A send saved by a version before the Prompt Ledger: native may have it
   * without a ledger row, so native evidence decides before any resend. */
  legacy?: true;
  /** An older version's send it recorded as never handed on: once native
   * evidence shows it is not there, it is held like any other Send. */
  unattempted?: true;
}
export type SendEnvelope =
  | Omit<import("@otk/protocol").OutboxPrompt, "parts">
  | import("@otk/protocol").OutboxCommand
  | import("@otk/protocol").OutboxShell;

/** The request a held Send stands for (addendum 6): its sealed envelope,
 * with a prompt's parts from its own content. A record kept before envelopes
 * were sealed is rebuilt from its content and input; its selection is left
 * out, so the session keeps the one it applies. */
export function heldSendRequest(
  target: Selection,
  row: LocalPromptRecord,
): import("@otk/protocol").OutboxInput {
  const envelope = row.envelope;
  if (envelope?.kind === "command" || envelope?.kind === "shell") {
    return envelope;
  }
  if (envelope) return { ...envelope, parts: serialize(row.content) };
  const identity = {
    sessionID: target.sessionID,
    messageID: row.messageID,
    ...(row.afterRecall ? { afterRecall: row.afterRecall } : {}),
  };
  if (row.input) {
    return { ...row.input, ...identity } as import("@otk/protocol").OutboxInput;
  }
  return {
    ...identity,
    mode: "normal",
    delivery: "queue",
    parts: serialize(row.content),
  };
}

/** The stored envelope of a request: a prompt's parts come from its content. */
export function sealedEnvelope(
  request: import("@otk/protocol").OutboxInput,
): SendEnvelope {
  if (request.kind === "command" || request.kind === "shell") return request;
  const { parts: _parts, ...envelope } = request;
  return envelope;
}
export interface MergedPromptRecord extends PromptIdentity {
  phase: "merged";
  into: string;
}
export type PromptRecord = LocalPromptRecord | MergedPromptRecord;

export function canAdoptForRecall(
  existing: PromptRecord | undefined,
  session: string,
): boolean {
  return !existing || existing.session === session &&
      (existing.phase === "sending" || existing.phase === "not-sent");
}

export function cancelableSendingPrompt(
  record: PromptRecord | undefined,
): record is LocalPromptRecord {
  return !!record && record.phase === "sending" && !record.orphanSource;
}
export function promptTargetFromKey(key: string): Selection | undefined {
  const separator = key.indexOf("/");
  if (separator < 0) return;
  return {
    sidecarId: key.slice(0, separator),
    sessionID: key.slice(separator + 1),
  };
}

export function promptProbe(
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

/** The registry relays evidence; the prompt owner decides custody and recovery. */
export function createPromptReloadReconciliation(input: {
  snapshot(): readonly PromptRecord[];
  current(id: string): PromptRecord | undefined;
  project(target: Selection, record: LocalPromptRecord): void;
  orphan(target: Selection, record: LocalPromptRecord): void;
  deleted?(target: Selection, record: LocalPromptRecord): void;
  restore(
    target: Selection,
    record: LocalPromptRecord,
    evidence: StorageReconcileState,
  ): void;
}): PersistedOwner & { read(): void } {
  const staged = new Map<
    string,
    { target: Selection; record: LocalPromptRecord; probe: StorageProbe }
  >();
  function read() {
    for (const record of input.snapshot()) {
      if (record.phase === "merged" || record.orphanSource) continue;
      const target = promptTargetFromKey(record.session);
      const probe = target && promptProbe(target, record.messageID);
      if (!target || probe?.kind !== "prompt") continue;
      staged.set(record.messageID, {
        target,
        record,
        // An older version's send may be in native without a ledger row:
        // only the prompt probe reads native evidence.
        probe: record.phase === "draft"
          ? { kind: "session", sessionID: target.sessionID }
          : record.legacy
          ? probe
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
      const disposition = restoredPromptDisposition(record, evidence);
      if (disposition === "keep") continue;
      staged.delete(id);
      if (disposition === "orphan") input.orphan(target, record);
      else if (disposition === "deleted") input.deleted?.(target, record);
      else if (disposition === "restore") {
        input.restore(target, record, evidence);
      }
    }
  }
  return { read, records, reconcile };
}

export function restoredPromptDisposition(
  record: LocalPromptRecord,
  evidence: StorageReconcileState,
) {
  if (evidence.state === "unavailable") return "keep";
  if (evidence.state === "orphan") {
    return evidence.tombstone ? "deleted" : "orphan";
  }
  if (record.phase === "draft" || record.orphanSource) return "done";
  return "restore";
}
export type RecallStatus = "removed" | "queued" | "forwarded";
export type RecallVerdict = "removed" | "forwarded" | {
  removed: ReadonlyMap<string, string>;
};
/** What the ledger knows of a held Send. Absent is not a failure: the pump
 * resends it under its own identity. Only a plain reason ends it. */
type SendEvidence =
  | true
  | { handoff(): void }
  | "absent"
  | { notSent: string };

export interface PromptRecords {
  draft(session: string): LocalPromptRecord | undefined;
  bubbles(session: string): LocalPromptRecord[];
  deletedPrompts(session: string): LocalPromptRecord[];
  recoverDeleted(source: LocalPromptRecord, destination: string): boolean;
  rehome(source: string, destination: string): boolean;
  discardDeleted(source: LocalPromptRecord): boolean;
  restore(saved: readonly PromptRecord[]): void;
  snapshot(): PromptRecord[];
  parkOrphan(record: LocalPromptRecord, source: string): void;
  discardOrphan(record: LocalPromptRecord): boolean;
  updateDraft(session: string, content: Draft, retain: boolean): void;
  send(
    messageID: string,
    input?: import("@otk/protocol").ComposerInput,
  ): boolean;
  /** A send with no composer draft (a command from the palette): the browser
   * holds it as an unacknowledged intent, already sending, until the
   * ledger's receipt (D117). */
  sendIntent(
    session: string,
    content: Draft,
    input?: import("@otk/protocol").ComposerInput,
  ): LocalPromptRecord;
  /** One-time upgrade: a send saved by an older version becomes a Sending
   * record for the prompt owner to resolve by native evidence. An existing
   * record with that ID always wins. A send the older version may have
   * handed to native (`attempted`, the default) is never sent again; one it
   * never attempted is held like any other Send (addendum 6). */
  adopt(record: LocalPromptRecord, facts?: { attempted: boolean }): boolean;
  submit(
    messageID: string,
    enqueue: (
      row: LocalPromptRecord,
      dispatched: () => void,
    ) => Promise<true | { refused: string }>,
  ): Promise<boolean>;
  /** Persist the exact request before it goes on the wire. */
  seal(messageID: string, envelope: SendEnvelope): boolean;
  /** Native evidence did not find an older version's never-attempted send:
   * it is an ordinary held Send from now on. */
  releaseUnattempted(messageID: string): boolean;
  /** Browser-held Sends the pump may hand to the ledger now. */
  pending(): LocalPromptRecord[];
  failSend(messageID: string, reason: string): void;
  /** The ledger acknowledged this intent: drop the browser's copy (D117).
   * `handoff` installs the ledger's projection before observers run. */
  receipt(messageID: string, handoff?: () => void): boolean;
  reconcile(
    messageID: string,
    lookup: (row: LocalPromptRecord) => Promise<SendEvidence>,
  ): Promise<"absent" | undefined>;
  edit(ids: string | readonly string[]): string | undefined;
  cancelSending(ids: string | readonly string[]): string | undefined;
  recall(
    source: readonly LocalPromptRecord[],
    remove: () => Promise<RecallVerdict>,
  ): Promise<void>;
  resumeRecall(
    messageID: string,
    lookup: () => Promise<RecallStatus | RecallVerdict>,
    remove: () => Promise<RecallVerdict>,
  ): Promise<void>;
  get(messageID: string): PromptRecord | undefined;
}

export const promptPartition = (row: PromptRecord): string =>
  row.retainedFrom ?? row.session;

/** All members of one transition (including a multi-prompt merge) share a write. */
export const promptRecordInputs = {
  split(value: unknown): ReadonlyMap<string, unknown> {
    const grouped = new Map<string, PromptRecord[]>();
    for (const row of value as PromptRecord[]) {
      const key = promptPartition(row);
      const rows = grouped.get(key) ?? [];
      rows.push(row);
      grouped.set(key, rows);
    }
    return grouped;
  },
  join(values: ReadonlyMap<string, unknown>): PromptRecord[] {
    return [...values.values()].flatMap((rows) => rows as PromptRecord[]);
  },
};

/** Append without changing the open editor's choices or moving its tokens. */
export function appendPrompt(open: Draft, incoming: Draft): Draft {
  const separator = open.input && incoming.input ? "\n\n" : "";
  const prefix = open.input + separator;
  const used = new Set(open.chips.map(({ id }) => id));
  function relocate(chip: Chip): Chip {
    let id = chip.id;
    while (used.has(id)) id += ":merged";
    used.add(id);
    return {
      ...chip,
      id,
      ...(chip.start !== undefined && chip.end !== undefined
        ? { start: chip.start + prefix.length, end: chip.end + prefix.length }
        : {}),
    };
  }
  const staged = open.editor && !open.editor.chipID
    ? appendPrompt({
      ...open,
      input: open.editor.text,
      chips: open.editor.chips ?? open.chips,
      editor: undefined,
    }, incoming)
    : undefined;
  return {
    ...open,
    input: prefix + incoming.input,
    chips: [...open.chips, ...incoming.chips.map(relocate)],
    ...(staged
      ? {
        editor: {
          text: staged.input,
          chips: staged.chips,
        },
      }
      : {}),
  };
}

export function editablePrompt(
  record: PromptRecord,
): record is LocalPromptRecord {
  return record.phase === "not-sent" || record.phase === "rejected";
}

/** The only phase transition that publishes a browser-owned Send. */
export function sendingPrompt(
  record: PromptRecord,
): LocalPromptRecord | undefined {
  if (record.phase !== "draft" && record.phase !== "not-sent") return;
  const { reason: _reason, ...content } = record;
  return { ...content, phase: "sending" };
}

/** A record as this version keeps it. A Not sent without a reason was
 * written by an older version for a send it could not confirm; it was never
 * refused, so it is held again for the pump (addendum 6). */
export function restoredRecord(row: PromptRecord): PromptRecord {
  if (row.phase !== "not-sent" || row.reason?.trim()) return row;
  const { reason: _reason, ...held } = row;
  return { ...held, phase: "sending" };
}

/** The plain reason when a Send could not be prepared and no cause names one. */
export const unpreparedReason = "This message could not be prepared to send.";

/** Sends sealed for the wire outlive this tab (addendum 6): any tab of this
 * OTK resumes them. Per message, so tabs never overwrite each other. */
export interface DurableSends {
  read(): LocalPromptRecord[];
  write(held: readonly LocalPromptRecord[], released: readonly string[]): void;
}

/** The Sends kept across tabs: sealed, held, and not an older version's. */
export function durableHeld(
  records: Iterable<PromptRecord>,
): LocalPromptRecord[] {
  return [...records].filter((row): row is LocalPromptRecord =>
    row.phase === "sending" && !!row.envelope && !row.legacy &&
    !row.orphanSource
  );
}

/** Browser storage for held Sends. Upload bytes belong to the tab that read
 * them and are not copied: such a Send asks for its attachment again. */
export function durableSends(
  storage:
    | Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">
    | null,
  prefix: string,
): DurableSends {
  const strip = (_key: string, value: unknown) =>
    _key === "dataBase64" ? undefined : value;
  return {
    read() {
      const rows: LocalPromptRecord[] = [];
      if (!storage) return rows;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        try {
          rows.push(parseJson(storage.getItem(key)!) as LocalPromptRecord);
        } catch {
          // An unreadable entry is not a Send.
        }
      }
      return rows;
    },
    write(held, released) {
      if (!storage) return;
      try {
        for (const id of released) storage.removeItem(prefix + id);
        for (const row of held) {
          storage.setItem(prefix + row.messageID, JSON.stringify(row, strip));
        }
      } catch {
        // The tab still holds them; only closing it would lose them.
      }
    },
  };
}

export function createPromptRecords(options: {
  save(records: readonly PromptRecord[]): void;
  publish(): void;
  durable?: DurableSends;
}): PromptRecords {
  // Sends another tab (or a closed one) sealed are held from the start, so a
  // tab with no checkpoint of its own still hands them over (addendum 6).
  const shared = options.durable?.read() ?? [];
  let records = new Map<string, PromptRecord>(
    shared.map((row) => [row.messageID, row]),
  );
  /** Message IDs this owner knows are in the shared store: a Send leaves it
   * once held nowhere here, whichever copy (shared or this tab's) won. */
  let stored = new Set(shared.map(({ messageID }) => messageID));

  function commit(next: Map<string, PromptRecord>, handoff?: () => void): void {
    options.save([...next.values()]);
    if (options.durable) {
      const held = durableHeld(next.values());
      const kept = new Set(held.map(({ messageID }) => messageID));
      // A Send still Sending here stays shared even if this copy is unsealed.
      const sending = new Set(
        [...next.values()].filter((row) => row.phase === "sending")
          .map(({ messageID }) => messageID),
      );
      options.durable.write(
        held,
        [...stored].filter((id) => !kept.has(id) && !sending.has(id)),
      );
      stored = new Set([
        ...kept,
        ...[...stored].filter((id) => sending.has(id)),
      ]);
    }
    records = next;
    // Transfer the existing projection before observers of the removal run.
    try {
      handoff?.();
    } finally {
      options.publish();
    }
  }
  function pickDraft(session: string): LocalPromptRecord | undefined {
    for (const row of records.values()) {
      if (
        row.session === session && row.phase === "draft" && !row.orphanSource
      ) return row;
    }
  }
  function bubbles(session: string): LocalPromptRecord[] {
    return [...records.values()].filter((row): row is LocalPromptRecord =>
      row.session === session && row.phase !== "draft" &&
      row.phase !== "merged" && !row.orphanSource
    );
  }
  function deletedPrompts(session: string): LocalPromptRecord[] {
    return [...records.values()].filter((row): row is LocalPromptRecord =>
      row.session === session && row.phase !== "merged" && !row.orphanSource &&
      editablePrompt(row)
    );
  }
  function ownsDeleted(source: LocalPromptRecord): boolean {
    return editablePrompt(source) && records.get(source.messageID) === source;
  }
  function recoverDeleted(
    source: LocalPromptRecord,
    destination: string,
  ): boolean {
    if (!ownsDeleted(source) || partitionFor(destination) !== undefined) {
      return false;
    }
    const { reason: _reason, afterRecall: _afterRecall, ...row } = source;
    const next = new Map(records);
    next.set(row.messageID, {
      ...row,
      session: destination,
      retainedFrom: promptPartition(source),
      phase: "draft",
    });
    commit(next);
    return true;
  }
  function rehome(source: string, destination: string): boolean {
    if (!source || !destination || source === destination) return false;
    const moving = [...records.values()].filter((row) =>
      row.session === source && !(row.phase !== "merged" && row.orphanSource)
    );
    if (!moving.length) return false;
    const next = new Map(records);
    for (const row of moving) {
      next.set(row.messageID, {
        ...row,
        session: destination,
        retainedFrom: promptPartition(row),
      });
    }
    commit(next);
    return true;
  }
  function discardDeleted(source: LocalPromptRecord): boolean {
    if (!ownsDeleted(source)) return false;
    const next = new Map(records);
    next.delete(source.messageID);
    commit(next);
    return true;
  }
  function partitionFor(session: string): string | undefined {
    for (const row of records.values()) {
      if (row.session === session) return promptPartition(row);
    }
  }
  // A fresh recovery destination inherits the original partition while it has
  // local records. New edits/recalls must share it so merges stay one write.
  function custody(session: string): Pick<PromptIdentity, "retainedFrom"> {
    const partition = partitionFor(session);
    return partition && partition !== session
      ? { retainedFrom: partition }
      : {};
  }
  function restore(saved: readonly PromptRecord[]): void {
    // Records adopted earlier in this load (an older version's sends, or
    // another tab's sealed Sends) stay; this tab's saved record wins on the
    // same ID.
    records = new Map([
      ...records,
      ...saved.map((row): [string, PromptRecord] => [row.messageID, row]),
    ]);
    options.publish();
  }
  function updateDraft(session: string, content: Draft, retain: boolean): void {
    const previous = pickDraft(session);
    if (!retain && !previous) return;
    const next = new Map(records);
    if (retain) {
      const messageID = previous?.messageID ?? ascendingID("msg");
      next.set(messageID, {
        ...custody(session),
        ...previous,
        session,
        messageID,
        phase: "draft",
        content,
      });
    } else next.delete(previous!.messageID);
    records = next;
    options.publish();
  }
  function snapshot(): PromptRecord[] {
    return [...records.values()];
  }
  function parkOrphan(record: LocalPromptRecord, source: string) {
    if (record.orphanSource || records.get(record.messageID) !== record) return;
    const next = new Map(records);
    next.set(record.messageID, { ...record, orphanSource: source });
    commit(next);
  }
  function discardOrphan(record: LocalPromptRecord): boolean {
    if (!record.orphanSource || records.get(record.messageID) !== record) {
      return false;
    }
    const next = new Map(records);
    next.delete(record.messageID);
    commit(next);
    return true;
  }
  function send(
    messageID: string,
    input?: import("@otk/protocol").ComposerInput,
  ): boolean {
    const row = records.get(messageID);
    const sending = row && sendingPrompt(row);
    if (!sending) return false;
    const next = new Map(records);
    next.set(messageID, input ? { ...sending, input } : sending);
    commit(next);
    return true;
  }
  function sendIntent(
    session: string,
    content: Draft,
    input?: import("@otk/protocol").ComposerInput,
  ): LocalPromptRecord {
    const row: LocalPromptRecord = {
      messageID: ascendingID("msg"),
      session,
      ...custody(session),
      phase: "sending",
      content,
      ...(input ? { input } : {}),
    };
    const next = new Map(records);
    next.set(row.messageID, row);
    commit(next);
    return row;
  }
  function adopt(
    record: LocalPromptRecord,
    { attempted }: { attempted: boolean } = { attempted: true },
  ): boolean {
    if (records.has(record.messageID)) return false;
    const next = new Map(records);
    next.set(record.messageID, {
      ...record,
      ...custody(record.session),
      phase: "sending",
      legacy: true,
      ...(attempted ? {} : { unattempted: true as const }),
    });
    commit(next);
    return true;
  }
  function seal(messageID: string, envelope: SendEnvelope): boolean {
    const row = records.get(messageID);
    if (row?.phase !== "sending") return false;
    const next = new Map(records);
    next.set(messageID, { ...row, envelope });
    commit(next);
    return true;
  }
  function releaseUnattempted(messageID: string): boolean {
    const row = records.get(messageID);
    if (row?.phase !== "sending" || !row.unattempted) return false;
    const { legacy: _legacy, unattempted: _unattempted, ...held } = row;
    const next = new Map(records);
    next.set(messageID, held);
    commit(next);
    return true;
  }
  function pending(): LocalPromptRecord[] {
    return [...records.values()].filter((row): row is LocalPromptRecord =>
      row.phase === "sending" && !row.legacy && !row.orphanSource
    );
  }
  function receipt(messageID: string, handoff?: () => void): boolean {
    const row = records.get(messageID);
    if (row?.phase !== "sending" && row?.phase !== "not-sent") return false;
    const next = new Map(records);
    next.delete(messageID);
    commit(next, handoff);
    return true;
  }
  /** The only Not sent transition: a terminal refusal in plain words. */
  function notSent(row: LocalPromptRecord, reason: string): void {
    if (records.get(row.messageID) !== row || row.phase !== "sending") return;
    const {
      envelope: _envelope,
      legacy: _legacy,
      unattempted: _unattempted,
      ...held
    } = row;
    const next = new Map(records);
    next.set(row.messageID, {
      ...held,
      phase: "not-sent",
      reason: reason.trim() || unpreparedReason,
    });
    commit(next);
  }
  function failSend(messageID: string, reason: string): void {
    const row = records.get(messageID);
    if (row?.phase === "sending") notSent(row, reason);
  }
  async function submit(
    messageID: string,
    enqueue: (
      row: LocalPromptRecord,
      dispatched: () => void,
    ) => Promise<true | { refused: string }>,
  ): Promise<boolean> {
    if (!send(messageID)) return false;
    const row = records.get(messageID) as LocalPromptRecord;
    let attempted = false;
    function dispatched() {
      attempted = true;
    }
    let accepted: true | { refused: string };
    try {
      accepted = await enqueue(row, dispatched);
    } catch (cause) {
      if (!attempted) {
        failSend(
          messageID,
          cause instanceof Error ? cause.message : unpreparedReason,
        );
      }
      throw cause;
    }
    // Sealing replaces the row; the same held Send is still this one.
    const held = records.get(messageID);
    if (held?.phase === "sending") {
      if (accepted === true) receipt(messageID);
      else notSent(held, accepted.refused);
    }
    return accepted === true;
  }
  async function reconcile(
    messageID: string,
    lookup: (row: LocalPromptRecord) => Promise<SendEvidence>,
  ): Promise<"absent" | undefined> {
    const row = records.get(messageID);
    if (row?.phase !== "sending") return;
    const evidence = await lookup(row);
    if (records.get(messageID) !== row) return;
    if (evidence === "absent") return "absent";
    if (typeof evidence === "object" && "notSent" in evidence) {
      notSent(row, evidence.notSent);
    } else {
      receipt(
        messageID,
        typeof evidence === "object" ? evidence.handoff : undefined,
      );
    }
  }
  function edit(ids: string | readonly string[]): string | undefined {
    const rows = [...new Set(typeof ids === "string" ? [ids] : ids)]
      .map((id) => records.get(id));
    const first = rows[0];
    if (
      !first ||
      !rows.every((row): row is LocalPromptRecord =>
        !!row && row.session === first.session && editablePrompt(row)
      )
    ) return;
    return moveToDraft(rows);
  }
  function cancelSending(ids: string | readonly string[]): string | undefined {
    const rows = [...new Set(typeof ids === "string" ? [ids] : ids)].map((id) =>
      records.get(id)
    );
    const first = rows[0];
    if (
      !first ||
      !rows.every((row): row is LocalPromptRecord =>
        cancelableSendingPrompt(row) && row.session === first.session
      )
    ) return;
    return moveToDraft(rows.map((row) => {
      const {
        envelope: _envelope,
        legacy: _legacy,
        unattempted: _unattempted,
        reason: _reason,
        ...clean
      } = row;
      return clean;
    }));
  }
  function moveToDraft(rows: LocalPromptRecord[]): string {
    const open = pickDraft(rows[0].session);
    const target = open ?? { ...rows.shift()!, phase: "draft" as const };
    const next = new Map(records);
    let content = target.content;
    for (const row of rows) {
      content = appendPrompt(content, row.content);
      next.set(row.messageID, {
        messageID: row.messageID,
        session: row.session,
        ...(row.retainedFrom === undefined
          ? {}
          : { retainedFrom: row.retainedFrom }),
        phase: "merged",
        into: target.messageID,
      });
    }
    const { reason: _reason, ...draft } = target;
    next.set(target.messageID, { ...draft, content });
    commit(next);
    return target.messageID;
  }
  function settleRecall(
    rows: LocalPromptRecord[],
    verdict: RecallVerdict,
  ): void {
    rows = rows.filter((row) =>
      row.phase === "recalling" && records.get(row.messageID) === row
    );
    if (!rows.length) return;
    if (verdict !== "forwarded") {
      moveToDraft(
        typeof verdict === "string" ? rows : rows.map((row) => ({
          ...row,
          afterRecall: verdict.removed.get(row.messageID),
        })),
      );
    } else {
      const next = new Map(records);
      for (const row of rows) next.delete(row.messageID);
      commit(next);
    }
  }
  async function recall(
    source: readonly LocalPromptRecord[],
    remove: () => Promise<RecallVerdict>,
  ): Promise<void> {
    const session = source[0]?.session;
    if (
      !session ||
      source.some((row) =>
        row.session !== session ||
        !canAdoptForRecall(records.get(row.messageID), session)
      )
    ) return;
    const partition = custody(session);
    const rows: LocalPromptRecord[] = source.map((row) => {
      const existing = records.get(row.messageID);
      const retained = existing?.retainedFrom !== undefined
        ? { retainedFrom: existing.retainedFrom }
        : partition;
      const {
        envelope: _envelope,
        legacy: _legacy,
        unattempted: _unattempted,
        reason: _reason,
        ...clean
      } = row;
      return { ...clean, ...retained, phase: "recalling" };
    });
    const next = new Map(records);
    for (const row of rows) next.set(row.messageID, row);
    commit(next);
    settleRecall(rows, await remove());
  }
  async function resumeRecall(
    messageID: string,
    lookup: () => Promise<RecallStatus | RecallVerdict>,
    remove: () => Promise<RecallVerdict>,
  ): Promise<void> {
    const row = records.get(messageID);
    if (row?.phase !== "recalling") return;
    const verdict = await lookup();
    if (records.get(messageID) !== row) return;
    settleRecall([row], verdict === "queued" ? await remove() : verdict);
  }
  return {
    draft: pickDraft,
    bubbles,
    deletedPrompts,
    recoverDeleted,
    rehome,
    discardDeleted,
    restore,
    snapshot,
    parkOrphan,
    discardOrphan,
    updateDraft,
    send,
    sendIntent,
    adopt,
    submit,
    seal,
    pending,
    releaseUnattempted,
    failSend,
    receipt,
    reconcile,
    edit,
    cancelSending,
    recall,
    resumeRecall,
    get: (messageID: string) => records.get(messageID),
  };
}
