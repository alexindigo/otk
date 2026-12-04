// SPDX-License-Identifier: LGPL-3.0-only
import { ascendingID } from "@otk/protocol";
import type { Chip, Draft } from "./drafts.ts";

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
  orphanSource?: string;
  reason?: string;
  afterRecall?: string;
}
export interface MergedPromptRecord extends PromptIdentity {
  phase: "merged";
  into: string;
}
export type PromptRecord = LocalPromptRecord | MergedPromptRecord;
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
  send(messageID: string): boolean;
  submit(
    messageID: string,
    enqueue: (
      row: LocalPromptRecord,
      dispatched: () => void,
    ) => Promise<boolean>,
  ): Promise<boolean>;
  failSend(messageID: string, reason: string): void;
  receipt(messageID: string): boolean;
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
    return bubbles(session).filter(editablePrompt);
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
    records = new Map(saved.map((row) => [row.messageID, row]));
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
  function send(messageID: string): boolean {
    const row = records.get(messageID);
    const sending = row && sendingPrompt(row);
    if (!sending) return false;
    const next = new Map(records);
    next.set(messageID, sending);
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
