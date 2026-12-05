// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActionControl,
  ActionOutcome,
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
  text?: string;
  source?(): string | Promise<string>;
  command?: string;
  path?: string;
  paths?: string;
  output?: string;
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

/** Capturing a target does not acquire its source; only Copy invokes it. */
export function replyCopyTarget<T extends ContentIdentity>(
  identity: T,
  available: boolean,
  source: NonNullable<ContentTarget["source"]>,
) {
  return { ...identity, source: available ? source : undefined };
}

export function reportAction(
  control: ActionControl,
  report: (outcome: Exclude<ActionOutcome, { kind: "shown" }>) => void,
): () => void {
  return () => {
    void control.run().then((outcome) => {
      if (outcome.kind !== "shown") report(outcome);
    });
  };
}
