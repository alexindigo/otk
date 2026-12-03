// SPDX-License-Identifier: LGPL-3.0-only
import type { DraftImages } from "@otk/client";
import { useOperationReporter } from "../keyboard/context.tsx";
import ActionButton from "./ActionButton.tsx";
import { AttachIcon } from "./ChromeIcons.tsx";

export default function AddImageToPrompt(props: {
  action: ReturnType<DraftImages["action"]>;
  class: string;
  imageName?: string;
}) {
  const report = useOperationReporter();
  return (
    <ActionButton
      action={props.action}
      class={props.class}
      focusableUnavailable
      tooltip={props.action.help()}
      label={props.imageName
        ? `Add to prompt: ${props.imageName}`
        : "Add to prompt"}
      onFeedback={props.imageName
        ? (outcome) => report(outcome.feedback)
        : undefined}
    >
      <AttachIcon />
      {!props.imageName && <span>Add to prompt</span>}
    </ActionButton>
  );
}
