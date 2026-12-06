// SPDX-License-Identifier: LGPL-3.0-only
import {
  ascendingID,
  isSessionID,
  type OutboxStatus,
  type StorageProbe,
  type StorageReconcileState,
} from "@otk/protocol";
import type { Chip, Draft } from "./drafts.ts";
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
}
export interface MergedPromptRecord extends PromptIdentity {
  phase: "merged";
  into: string;
}
export type PromptRecord = LocalPromptRecord | MergedPromptRecord;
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
      const target = promptTargetFromKey(record.session);
      const probe = target && promptProbe(target, record.messageID);
      if (!target || probe?.kind !== "prompt") continue;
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
      const disposition = restoredPromptDisposition(record, evidence);
      if (disposition === "keep") continue;
      staged.delete(id);
      if (disposition === "orphan") input.orphan(target, record);
      else if (disposition === "deleted") input.deleted?.(target, record);
      else if (disposition === "restore") {
        input.restore(
          target,
          record,
          evidence.state === "current"
            ? evidence.outbox ?? null
            : evidence.state === "settled"
            ? {
              state: {
                phase: "settled",
                result: "ok",
                reason: "opencode has the prompt",
              },
            }
            : null,
        );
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
type SendEvidence = boolean | { handoff(): void };

export interface PromptRecords {
  draft(session: string): LocalPromptRecord | undefined;
  bubbles(session: string): LocalPromptRecord[];
  deletedPrompts(session: string): LocalPromptRecord[];
  recoverDeleted(source: LocalPromptRecord, destination: string): boolean;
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
   * record with that ID always wins. */
  adopt(record: LocalPromptRecord): boolean;
  submit(
    messageID: string,
    enqueue: (
      row: LocalPromptRecord,
      dispatched: () => void,
    ) => Promise<boolean>,
  ): Promise<boolean>;
  failSend(messageID: string, reason: string): void;
  /** The ledger acknowledged this intent: drop the browser's copy (D117).
   * `handoff` installs the ledger's projection before observers run. */
  receipt(messageID: string, handoff?: () => void): boolean;
  reconcile(
    messageID: string,
    lookup: (row: LocalPromptRecord) => Promise<SendEvidence>,
  ): Promise<void>;
  edit(ids: string | readonly string[]): string | undefined;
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
  return {
    ...open,
    input: prefix + incoming.input,
    chips: [...open.chips, ...incoming.chips.map(relocate)],
    ...(open.editor && !open.editor.chipID
      ? {
        editor: {
          text: open.editor.text +
            (open.editor.text && incoming.input ? "\n\n" : "") + incoming.input,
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

export function createPromptRecords(options: {
  save(records: readonly PromptRecord[]): void;
  publish(): void;
}): PromptRecords {
  let records = new Map<string, PromptRecord>();

  function commit(next: Map<string, PromptRecord>, handoff?: () => void): void {
    options.save([...next.values()]);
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
    // Records adopted earlier in this load (an older version's sends) stay;
    // a saved record wins on the same ID.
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
  function adopt(record: LocalPromptRecord): boolean {
    if (records.has(record.messageID)) return false;
    const next = new Map(records);
    next.set(record.messageID, {
      ...record,
      ...custody(record.session),
      phase: "sending",
    });
    commit(next);
    return true;
  }
  function receipt(messageID: string, handoff?: () => void): boolean {
    const row = records.get(messageID);
    if (row?.phase !== "sending" && row?.phase !== "not-sent") return false;
    const next = new Map(records);
    next.delete(messageID);
    commit(next, handoff);
    return true;
  }
  function notSent(row: LocalPromptRecord, reason?: string): void {
    if (records.get(row.messageID) !== row || row.phase !== "sending") return;
    const next = new Map(records);
    next.set(row.messageID, {
      ...row,
      phase: "not-sent",
      ...(reason ? { reason } : {}),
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
    ) => Promise<boolean>,
  ): Promise<boolean> {
    if (!send(messageID)) return false;
    const row = records.get(messageID) as LocalPromptRecord;
    let attempted = false;
    function dispatched() {
      attempted = true;
    }
    let accepted: boolean;
    try {
      accepted = await enqueue(row, dispatched);
    } catch (cause) {
      if (!attempted) {
        notSent(row, cause instanceof Error ? cause.message : undefined);
      }
      throw cause;
    }
    if (records.get(messageID) === row) {
      if (accepted) receipt(messageID);
      else notSent(row);
    }
    return accepted;
  }
  async function reconcile(
    messageID: string,
    lookup: (row: LocalPromptRecord) => Promise<SendEvidence>,
  ): Promise<void> {
    const row = records.get(messageID);
    if (row?.phase !== "sending") return;
    const accepted = await lookup(row);
    if (records.get(messageID) !== row) return;
    if (accepted) {
      receipt(
        messageID,
        typeof accepted === "object" ? accepted.handoff : undefined,
      );
    } else notSent(row);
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
        row.session !== session || records.has(row.messageID)
      )
    ) return;
    const partition = custody(session);
    const rows: LocalPromptRecord[] = source.map((row) => ({
      ...row,
      ...partition,
      phase: "recalling",
    }));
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
    failSend,
    receipt,
    reconcile,
    edit,
    recall,
    resumeRecall,
    get: (messageID: string) => records.get(messageID),
  };
}
