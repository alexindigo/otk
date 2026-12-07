// SPDX-License-Identifier: LGPL-3.0-only
import type { DraftRecovery } from "@otk/client";
import type { Element } from "solid-js";
import OperationFeedback from "./OperationFeedback.tsx";
import { copyText } from "../clipboard.ts";

/** The same recovery and explicit discard actions in either notice lane. */
export default function DraftRecoveryNotice(
  props: { recovery: DraftRecovery; destination?: string },
): Element {
  const recovery = () => props.recovery;
  const text = () => recovery().draft.editor?.text || recovery().draft.input;
  const orphan = () => recovery().cause === "orphan";
  function putInComposer() {
    if (props.destination) recovery().put?.(props.destination);
  }
  async function copyRecovery() {
    await copyText(text());
  }
  return (
    <OperationFeedback
      feedback={{
        kind: "info",
        text: orphan()
          ? `From ${recovery().source}`
          : `Draft kept separately: ${
            recovery().draft.editor?.text || recovery().draft.input.trim() ||
            recovery().draft.chips.map((chip) => chip.label).join(", ") ||
            "Empty draft"
          }`,
        action: orphan()
          ? props.destination
            ? { label: "Put in composer", run: putInComposer }
            : undefined
          : {
            label: "Recover draft",
            description:
              "Retained draft - load this text and its attachments into the composer.",
            run: () => recovery().run(),
          },
      }}
      extraActions={orphan()
        ? [{ key: "copy", label: "Copy", run: copyRecovery }]
        : undefined}
      dismissLabel={orphan() ? "Discard" : "Discard draft"}
      onDismiss={() => recovery().discard()}
    />
  );
}
