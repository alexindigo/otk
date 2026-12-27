// SPDX-License-Identifier: LGPL-3.0-only
/** One composer send, from the captured draft to every feature's follow-up. */
import type { PromptDelivery, PromptPart } from "@otk/protocol";
import type { Draft, DraftSendCapture } from "./drafts.ts";
import {
  type PromptChoices,
  type PromptSelection,
  submittedChoices,
} from "./prompt-selection.ts";

export interface ComposerSubmitFeature {
  /** Send the draft another way; true means it was handled. */
  submit?(
    draft: Draft,
    parts: PromptPart[],
    selection: PromptChoices,
    capture?: DraftSendCapture,
  ): boolean | Promise<boolean>;
  /** The draft was sent, by a feature (`handled`) or by the default send. */
  submitted?(
    draft: Draft,
    selection: PromptChoices,
    handled: boolean,
  ): void | Promise<void>;
}

export interface ComposerSubmitPorts {
  /** In order: the first one that handles the draft wins. */
  features: readonly ComposerSubmitFeature[];
  capture(draft: Draft): DraftSendCapture | undefined;
  serialize(draft: Draft): PromptPart[];
  selection(draft: Draft): PromptSelection;
  send(
    parts: PromptPart[],
    mode: Draft["mode"],
    selection: PromptChoices,
    capture: DraftSendCapture | undefined,
    delivery: PromptDelivery,
  ): Promise<void>;
  /** A follow-up failed after the draft was sent. */
  fail(cause: unknown): void;
}

async function submitToFeatures(
  features: readonly ComposerSubmitFeature[],
  draft: Draft,
  parts: PromptPart[],
  selection: PromptChoices,
  draftSend: DraftSendCapture | undefined,
): Promise<boolean> {
  for (const feature of features) {
    if (await feature.submit?.(draft, parts, selection, draftSend)) return true;
  }
  return false;
}

/** The draft is already sent: one failed follow-up never stops the others. */
async function notifySubmitted(
  { features, fail }: Pick<ComposerSubmitPorts, "features" | "fail">,
  draft: Draft,
  selection: PromptChoices,
  handled: boolean,
): Promise<void> {
  for (const feature of features) {
    try {
      await feature.submitted?.(draft, selection, handled);
    } catch (cause) {
      fail(cause);
    }
  }
}

/** Rejects when the send fails; the draft is then untouched and no feature is
 * told it was sent. */
export async function submitComposerDraft(
  ports: ComposerSubmitPorts,
  draft: Draft,
  activation: string,
  delivery: PromptDelivery,
): Promise<void> {
  // Capture before serializing: the send belongs to the draft as it was.
  const capture = ports.capture(draft);
  const draftSend = capture && { ...capture, activation };
  const parts = ports.serialize(draft);
  // One projection for every outlet: the captured choices and which of
  // them the person changed (addendum 4).
  const selection = submittedChoices(ports.selection(draft));
  const handled = await submitToFeatures(
    ports.features,
    draft,
    parts,
    selection,
    draftSend,
  );
  if (!handled) {
    await ports.send(parts, draft.mode, selection, draftSend, delivery);
  }
  await notifySubmitted(ports, draft, selection, handled);
}
