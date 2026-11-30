// SPDX-License-Identifier: LGPL-3.0-only
import { Match, Switch } from "solid-js";
import "./StateShape.css" with { type: "text" };

/** Shape, not a font glyph, carries state when color is unavailable. */
export type StateShapeKind =
  | "cross"
  | "half-disc"
  | "check"
  | "circle"
  | "diamond"
  | "loading"
  | "reload"
  | "retry";
export default function StateShape(
  props: { kind: StateShapeKind; class?: string },
) {
  return (
    <svg
      class={["otk-state-shape", props.class]}
      viewBox={props.kind === "diamond" ? "0 0 12 12" : "0 0 10 10"}
      aria-hidden="true"
    >
      <Switch>
        <Match when={props.kind === "cross"}>
          <path d="m2 2 6 6m0-6L2 8" />
        </Match>
        <Match when={props.kind === "check"}>
          <path d="m1.5 5 2.5 2.5 4.5-5" />
        </Match>
        <Match when={props.kind === "circle"}>
          <circle cx="5" cy="5" r="4" />
        </Match>
        <Match when={props.kind === "diamond"}>
          <path d="M6 1 11 6 6 11 1 6ZM4 6h4" />
        </Match>
        <Match when={props.kind === "half-disc"}>
          <circle cx="5" cy="5" r="4" />
          <path d="M5 1a4 4 0 0 0 0 8Z" fill="currentColor" stroke="none" />
        </Match>
        <Match when={props.kind === "loading"}>
          <circle cx="5" cy="5" r="4" stroke-dasharray="1 2" />
        </Match>
        <Match when={props.kind === "retry"}>
          <path d="M8 4a3.5 3.5 0 1 0 .2 2M8 1v3H5" />
        </Match>
        <Match when={props.kind === "reload"}>
          <path d="M1.5 4A3.6 3.6 0 0 1 8 3.5L8.5 1M8 3.5H5.5M8.5 6A3.6 3.6 0 0 1 2 6.5L1.5 9M2 6.5h2.5" />
        </Match>
      </Switch>
    </svg>
  );
}
