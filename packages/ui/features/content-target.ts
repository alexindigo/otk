// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActionControl,
  ActionFeedback,
  CodeBlockSource,
  DisclosureIdentity,
} from "@otk/client";

export type RecordPlacement = NonNullable<DisclosureIdentity["placement"]>;
export const TEXT_SNIPPET = "text-snippet";
export const CODE_CONTROLS = "code-controls";

export interface ContentIdentity {
  /** Stable presentation lifetime, separate from native action boundaries. */
  ownerID?: string;
  sidecarId?: string;
  sessionID?: string;
  label?: string;
  messageID?: string;
  partID?: string;
  callID?: string;
  directory?: string;
}
export interface ContentTarget extends ContentIdentity {
  code?: CodeBlockSource;
  snippet?: string;
  lastID?: string;
  completed?: boolean;
  queued?: boolean;
  recall?(): void;
  /** A prompt bubble's one action set (Copy, Recall, Revert, ...). */
  prompt?: import("@otk/client").PromptActions;
  text?: string;
  source?(): string | undefined;
  sourceUnavailable?(): string;
  command?: string;
  path?: string;
  paths?: string;
  output?: string;
  loadOutput?(): Promise<string | undefined>;
  placement?: RecordPlacement;
}

export const contentIdentityKey = (identity: ContentIdentity) =>
  JSON.stringify([
    identity.sidecarId,
    identity.sessionID,
    identity.ownerID ?? identity.messageID,
    identity.partID,
    identity.callID,
  ]);

export function contentActionKey(identity: ContentTarget): string {
  return JSON.stringify([
    identity.partID !== undefined || identity.callID !== undefined
      ? identity.placement ?? "transcript"
      : "transcript",
    contentIdentityKey(identity),
  ]);
}

/** A target borrows resident source; activation must never acquire it. */
export function replyCopyTarget<T extends ContentIdentity>(
  identity: T,
  available: boolean,
  copy: { text(): string | undefined; unavailable(): string },
) {
  return {
    ...identity,
    source: available ? copy.text : undefined,
    sourceUnavailable: available ? copy.unavailable : undefined,
  };
}

export function reportAction(
  control: ActionControl,
  report: (outcome: ActionFeedback) => void,
): () => void {
  return () => {
    void control.run().then((outcome) => {
      if ("feedback" in outcome) report(outcome);
    });
  };
}
