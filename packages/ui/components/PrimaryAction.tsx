// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import type { PrimaryActionState } from "@otk/client";
import { primaryActionBusy } from "./primary-action-busy.ts";
import ButtonFace from "./ButtonFace.tsx";
import type { UnsettledPaint } from "./Unsettled.tsx";

/** Persistent primary control. Callers supply state and an owner-bound intent. */
export default function PrimaryAction(props: {
  state: PrimaryActionState;
  class: string;
  type?: "button" | "submit";
  /** A submit primary may belong to a form outside its footer. */
  form?: string;
  title?: string;
  tooltip?: string;
  description?: string;
  armed?: boolean;
  unsettled?: UnsettledPaint;
  action?: string;
  children?: Element;
  ref?(element: HTMLButtonElement): void;
  onInvoke(): void;
}): Element {
  return (
    <ButtonFace
      appearance="primary"
      type={props.type ?? "button"}
      form={props.form}
      ref={props.ref}
      class={props.class}
      unsettled={props.unsettled}
      data-primary-action="true"
      data-action={props.action}
      data-interrupt-confirmation={props.armed || undefined}
      aria-label={props.state.label}
      aria-disabled={props.state.available ? "false" : "true"}
      aria-busy={primaryActionBusy(props.state, props.unsettled)}
      help={[
        props.tooltip ?? props.title,
        props.state.reason ? undefined : props.description,
        props.state.progress,
        props.state.reason,
      ].filter(Boolean).join(" ")}
      onClick={(event) => {
        // aria-disabled preserves focus, but does not suppress activation.
        if (!props.state.available) event.preventDefault();
        else if (props.type !== "submit") props.onInvoke();
      }}
    >
      {props.children ?? props.state.label}
    </ButtonFace>
  );
}
