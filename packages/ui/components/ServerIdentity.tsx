// SPDX-License-Identifier: LGPL-3.0-only
import { dynamic } from "@solidjs/web";
import { type Element, Show } from "solid-js";
import { ControlIcon } from "./ControlValue.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import { tooltip } from "./tooltip.ts";
import "./ServerIdentity.css" with { type: "text" };

/** One identity frame; callers inject facts, semantics and outer placement. */
export default function ServerIdentity(props: {
  element?: "div" | "header";
  heading?: "span" | "h2" | "h3";
  layout?: "row" | "subgrid";
  class?: string;
  labelClass?: string;
  id?: string;
  description?: string;
  help?: string;
  leading?: Element;
  label?: string;
  labelId?: string;
  actions?: Element;
  onOpen?(): void;
}): Element {
  const Frame = dynamic(() => props.onOpen ? "button" : props.element ?? "div");
  const Label = dynamic(() => props.heading ?? "span");
  const native = nativeAttributes(() => ({
    onClick: props.onOpen,
    title: props.onOpen ? undefined : props.description,
  }));
  return (
    <Frame
      class={["otk-server-identity", props.class].filter(Boolean).join(" ")}
      data-layout={props.layout ?? "row"}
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
          class={[
            "otk-server-label",
            props.heading && props.heading !== "span"
              ? "otk-server-identity-heading"
              : undefined,
            props.labelClass,
          ].filter(Boolean).join(" ")}
          id={props.labelId}
        >
          {props.label}
        </Label>
      </Show>
      {props.actions}
    </Frame>
  );
}
