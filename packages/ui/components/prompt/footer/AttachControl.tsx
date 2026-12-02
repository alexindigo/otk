// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "solid-js";
import ActionButton from "../../ActionButton.tsx";
import { AttachIcon } from "../../ChromeIcons.tsx";

export default function AttachControl(props: {
  action: ComponentProps<typeof ActionButton>["action"];
}) {
  return (
    <ActionButton
      action={props.action}
      class="otk-icon-button"
      label="Attach files"
      title="Attach files"
    >
      <AttachIcon />
    </ActionButton>
  );
}
