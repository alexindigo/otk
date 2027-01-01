// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CommandInput,
  PromptInput,
  PromptPart,
  ShellInput,
} from "./rpc.ts";
import type { ContentSession } from "./content.ts";
import type { PublicFailure } from "./requests.ts";

export type OutboxPrompt = PromptInput & {
  /** Absent on records written before commands and shell joined the ledger. */
  kind?: "prompt";
  messageID: string;
  mode: "normal";
  branchScope?: { profile: string; boundaryID?: string };
  branchConsent?: string;
  /** A fresh Send may replace only the tombstone that released its draft. */
  afterRecall?: string;
};
/** A slash command or skill: handed over at once, never queued. */
export type OutboxCommand = CommandInput & {
  kind: "command";
  messageID: string;
  afterRecall?: string;
};
/** A shell command: handed over at once, never queued. */
export type OutboxShell = ShellInput & {
  kind: "shell";
  messageID: string;
  afterRecall?: string;
};
/** A slash command, skill or shell command as the composer builds it; the
 * ledger record gives it its session and identity. */
export type ComposerInput =
  | Omit<OutboxCommand, "sessionID" | "messageID" | "afterRecall">
  | Omit<OutboxShell, "sessionID" | "messageID" | "afterRecall">;
/** Every composer send is one ledger record (addendum 1). */
export type OutboxInput = OutboxPrompt | OutboxCommand | OutboxShell;
export type LedgerKind = "prompt" | "command" | "shell";
export function ledgerKind(input: Pick<OutboxInput, "kind">): LedgerKind {
  return input.kind ?? "prompt";
}

/** What the bubble shows for an input before native has it: the prompt's
 * parts, a command as typed, a shell command as typed. */
export function ledgerInputParts(
  input: OutboxInput | ComposerInput,
): PromptPart[] {
  switch (input.kind) {
    case "command":
      return [
        {
          kind: "text",
          text: `/${input.skill?.name ?? input.command}${
            input.arguments ? ` ${input.arguments}` : ""
          }`,
        },
        ...(input.parts ?? []),
      ];
    case "shell":
      return [{ kind: "text", text: input.command }];
    default:
      return input.parts;
  }
}

/** Bind the choice to the staged tail and distinguish a later restage. */
export function promptBranchBoundary(session: ContentSession): string | null {
  if (!session.revert) return null;
  return JSON.stringify([
    session.revert.boundaryID,
    session.revert.messageIDs,
    session.time.updated,
  ]);
}
export type OutboxID = Pick<OutboxInput, "sessionID" | "messageID">;
/** One Prompt Ledger record as the browser sees it. The state is the fact;
 * the flags are what the ledger would accept now, so the bubble never guesses. */
export interface OutboxItem {
  origin?: import("./content.ts").PromptOrigin;
  messageID: string;
  createdAt: number;
  parts: (PromptPart | {
    kind: "file";
    source: "queued-upload";
    name: string;
    mime: string;
  })[];
  intent: "queue" | "steer";
  /** A command or shell record; absent for a prompt. */
  kind?: "command" | "shell";
  state: import("./prompt-ledger.ts").LedgerState;
  /** Recall would take this record back now (OTK's copy or native pending). */
  recallable?: true;
  /** Exact native evidence can resolve this unknown delivery. */
  checkable?: true;
  /** Explicit Send again may create a new linked intent (decision 3). */
  resendable?: true;
  /** The branch boundary a consent hold is bound to. */
  consentBoundary?: string;
  /** This intent repeats an unconfirmed one (Send again). */
  linkedTo?: string;
  /** The intent an explicit Send again created from this one. */
  resentAs?: string;
  /** Native's own message is this record's bubble (D119). */
  nativeBubble?: true;
  /** True when this record is accepted in native's inbox while the session is idle. */
  sessionIdle?: true;
  /** The selection fields this Send edited, while the ledger holds its input:
   * a reload or another tab shows them until native confirms them. */
  selection?: LedgerSelection;
}
export type LedgerSelection = Pick<
  PromptInput,
  "agent" | "model" | "variant" | "selectionEdits"
>;
/** A Send's edited selection, never its body. Shell applies no selection. */
export function ledgerSelection(
  input: OutboxInput | undefined,
): LedgerSelection | undefined {
  if (!input || input.kind === "shell") return;
  const edits = input.selectionEdits;
  if (!edits?.length) return;
  return {
    ...(edits.includes("agent") && input.agent !== undefined
      ? { agent: input.agent }
      : {}),
    ...(edits.includes("model") && input.model !== undefined
      ? { model: { provider: input.model.provider, model: input.model.model } }
      : {}),
    ...(edits.includes("variant") && input.variant !== undefined
      ? { variant: input.variant }
      : {}),
    selectionEdits: [...edits],
  };
}
export interface OutboxFrame {
  t: "session.outbox";
  sessionID: string | null;
  items: OutboxItem[];
  /** Records that left this frame, with the state they left in. */
  settled?: readonly {
    messageID: string;
    state: import("./prompt-ledger.ts").LedgerState;
  }[];
  /** Live ERR5 notification reference, not a second retained failure. */
  rejection?: { messageID: string; failure: PublicFailure };
}
export interface OutboxWriteReceipt {
  messageID: string;
  state: import("./prompt-ledger.ts").LedgerState;
}
export interface OutboxStatus {
  state: import("./prompt-ledger.ts").LedgerState;
  /** The fingerprint a re-Send of this recalled identity must name. */
  afterRecall?: string;
  /** Same record as the session view while the ledger holds its input. */
  item?: OutboxItem;
}
