// SPDX-License-Identifier: LGPL-3.0-only
import { dynamic } from "@solidjs/web";
import { type Element, Show } from "solid-js";
import { ControlIcon } from "./ControlValue.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import { tooltip } from "./tooltip.ts";

/** One identity frame; connection, settings and check owners inject their facts. */
export default function ServerIdentity(props: {
  variant: "connection" | "settings" | "check";
  id?: string;
  description?: string;
  help?: string;
  leading?: Element;
  label?: string;
  labelId?: string;
  actions?: Element;
  onOpen?(): void;
}): Element {
  const Frame = dynamic(() =>
    props.onOpen ? "button" : props.variant === "settings" ? "header" : "div"
  );
  const Label = dynamic(() =>
    props.variant === "connection"
      ? "span"
      : props.variant === "settings"
      ? "h2"
      : "h3"
  );
  const native = nativeAttributes(() => ({
    onClick: props.onOpen,
    title: props.onOpen ? undefined : props.description,
  }));
  return (
    <Frame
      class={props.variant === "check"
        ? "otk-server-check-head"
        : props.variant === "connection"
        ? props.onOpen
          ? "otk-connection-heading otk-server-status"
          : "otk-connection-heading"
        : undefined}
      data-connection={props.id}
      type={props.onOpen ? "button" : undefined}
      aria-label={props.onOpen ? props.description : undefined}
      {...tooltip(props.help)}
      ref={native.ref}
      {...native.attributes}
    >
      <Show when={props.leading}>
        <ControlIcon>{props.leading}</ControlIcon>
      </Show>
      <Show when={props.label !== undefined}>
        <Label
          class={props.variant === "connection"
            ? "otk-server-label"
            : props.variant === "check"
            ? "otk-control-label"
            : undefined}
          id={props.labelId}
        >
          {props.label}
        </Label>
      </Show>
      {props.actions}
    </Frame>
  );
}
