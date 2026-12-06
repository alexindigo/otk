// SPDX-License-Identifier: LGPL-3.0-only
import type { ActionControl } from "@otk/client";
import { Show } from "solid-js";
import ActionButton from "./ActionButton.tsx";
import { ReloadIcon } from "./ChromeIcons.tsx";

/** The server's Check and the tab's Reload share a control, not a lifetime. */
export default function ServerReloadAction(props: {
  action: ActionControl;
  kind: "check" | "reload";
  pending: boolean;
  face: "icon" | "label";
  label: string;
  class: string;
  tooltip?: string;
  attributes?: { [key: `data-${string}`]: string | undefined };
  ref?(element: HTMLElement): void;
}) {
  const reason = () =>
    props.kind === "reload"
      ? "Saving work for Reload."
      : "Checking connection.";
  const control: ActionControl = {
    availability: () =>
      props.pending
        ? { available: false, reason: reason() }
        : props.action.availability(),
    subscribe: (listener) => props.action.subscribe(listener),
    run: () => props.action.run(),
  };
  return (
    <ActionButton
      action={control}
      status="owner-tooltip"
      appearance={props.kind === "reload" && props.face === "label"
        ? "primary"
        : undefined}
      busy={props.pending}
      label={props.label}
      class={props.class}
      tooltip={props.tooltip}
      attributes={props.attributes}
      ref={props.ref}
    >
      <Show when={props.kind === "reload" || props.face === "icon"}>
        <ReloadIcon />
      </Show>
      <Show when={props.face === "label"}>
        <span class="otk-control-label">{props.label}</span>
      </Show>
    </ActionButton>
  );
}
