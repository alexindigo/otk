// SPDX-License-Identifier: LGPL-3.0-only
/** One-time upgrade of sends saved by an older version (D123: the prompt
 * owner restores itself). Each becomes a Sending prompt record, which the
 * prompt owner then resolves by native evidence: delivered input is retired,
 * missing input is offered back with Edit. Nothing is resent automatically
 * and nothing is dropped silently: a send stays in its old key until the
 * prompt owner has durably adopted it. */
import { ascendingID, type PromptInput, type PromptPart } from "@otk/protocol";
import { recalledPromptDraft } from "./drafts.ts";
import type { Draft } from "./drafts.ts";
import { sessionKey } from "./index.ts";
import type { PendingSend } from "./pending-send.ts";
import type { PromptRecords } from "./prompt-record.ts";
import type { ReloadOwner } from "./reload.ts";
import type { Selection } from "./session.ts";

/** A send as an older version saved it. */
export interface LegacySend {
  id: string;
  messageID?: string;
  /** Whether the older version handed it on (to OTK or native). */
  attempted?: boolean;
  forwarded?: boolean;
  prompt?: Pick<PromptInput, "parts" | "agent" | "model" | "variant">;
  entry?: Pick<PendingSend, "message">;
}
type LegacySends = { target: Selection; sends: LegacySend[] }[];
type LegacyRows = {
  target: Selection;
  sends: Pick<PendingSend, "message">[];
}[];

/** The draft an older version's send carried: its prompt, else the text,
 * agent and attachments of its pending row. */
export function legacySendDraft(send: LegacySend): Draft | undefined {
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

/** Whether the older version recorded that this send never left the
 * browser. Only then is it safe to hand over again (addendum 6); without the
 * record it may have reached native. */
export function legacySendUnattempted(send: LegacySend): boolean {
  return send.attempted === false && send.forwarded !== true;
}

/** Hand one older send to the prompt owner. A send that never got a native
 * identity gets a fresh one: its evidence is absence, so it comes back with
 * Edit. False when there is nothing to keep or the owner already has it. */
export function adoptLegacySend(
  prompts: Pick<PromptRecords, "adopt">,
  target: Selection,
  send: LegacySend,
): boolean {
  const content = legacySendDraft(send);
  if (!content || !content.input && !content.chips.length) return false;
  return prompts.adopt({
    messageID: send.messageID ?? ascendingID("msg"),
    session: sessionKey(target.sidecarId, target.sessionID),
    phase: "sending",
    content,
  }, { attempted: !legacySendUnattempted(send) });
}

/** The reload owners for the keys an older version saved sends under. They
 * only read during restore; `adopt()` runs once the reload is ready, and a
 * send leaves its old key only after the prompt owner wrote it. */
export function createLegacySendUpgrade(
  prompts: () => Pick<PromptRecords, "adopt"> | undefined,
): { sends: ReloadOwner; transcripts: ReloadOwner; adopt(): void } {
  let sends: LegacySends = [];
  let rows: LegacyRows = [];
  /** Adopt each send; keep the ones the owner could not take yet. */
  function take<T>(
    groups: { target: Selection; sends: T[] }[],
    send: (value: T) => LegacySend,
  ) {
    const owner = prompts();
    if (!owner) return groups;
    return groups.flatMap(({ target, sends }) => {
      const left = sends.filter((value) => {
        try {
          adoptLegacySend(owner, target, send(value));
          return false;
        } catch (cause) {
          console.error("Legacy send upgrade diagnostic", cause);
          return true;
        }
      });
      return left.length ? [{ target, sends: left }] : [];
    });
  }
  return {
    sends: {
      snapshot: () => sends,
      restore(value) {
        sends = (value ?? []) as LegacySends;
      },
    },
    transcripts: {
      snapshot: () => rows,
      restore(value) {
        rows = (value ?? []) as LegacyRows;
      },
    },
    adopt() {
      sends = take(sends, (send) => send);
      rows = take(rows, ({ message }) => ({
        id: message.id,
        messageID: message.id,
        entry: { message },
      }));
    },
  };
}
