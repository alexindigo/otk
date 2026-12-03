// SPDX-License-Identifier: LGPL-3.0-only
import type { Feedback } from "@otk/client";
import { type Element, Show } from "solid-js";
import FeedbackStatus from "./FeedbackStatus.tsx";
import "./PaneState.css" with { type: "text" };
/** Data and callbacks only; the transcript owner supplies this shared grid cell. */
export default function PaneState(
  props: {
    feedback?: Feedback;
    /** Plain, in-flow copy where no layout or action slot is needed. */
    message?: string;
    children?: Element;
    class?: string;
    placement?: "center" | "flow";
  },
): Element {
  return (
    <Show
      when={props.message}
      fallback={
        <div
          class={[
            "otk-pane-state",
            props.placement === "flow" && "is-in-flow",
            props.class,
          ].filter(Boolean).join(" ")}
        >
          <div class="otk-pane-state-content">
            {props.feedback
              ? <FeedbackStatus feedback={props.feedback} />
              : props.children}
          </div>
        </div>
      }
    >
      {(message) => <p class={props.class ?? "otk-muted"}>{message()}</p>}
    </Show>
  );
}
