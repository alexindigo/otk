// SPDX-License-Identifier: LGPL-3.0-only
import "./DotRail.css" with { type: "text" };
import { For } from "solid-js";

/** A decorative trail; the caller owns the meaning of its motion. */
export default function DotRail(props: {
  state: "running" | "idle";
  flow?: "start" | "end";
  fade?: boolean;
  field?: boolean;
  sweep?: boolean;
  variant?: "check";
  charge?: { totalMs: number; elapsedMs: number };
  class?: string;
  lightClass?: string;
}) {
  return (
    <span
      class={["otk-dot-rail", props.class]}
      data-state={props.state}
      data-flow={props.flow ?? "end"}
      data-fade={props.fade || undefined}
      data-variant={props.variant ??
        (props.field ? "field" : props.sweep ? "sweep" : undefined)}
      data-sweep={props.variant && props.sweep || undefined}
      aria-hidden="true"
    >
      <span class={["otk-dot-rail-light", props.lightClass]} />
      <For each={props.charge ? [props.charge] : []}>
        {(charge) => (
          <span
            class="otk-dot-rail-charge"
            style={{
              "--charge-total": `${charge.totalMs}ms`,
              "--charge-offset": `${-charge.elapsedMs}ms`,
            }}
          />
        )}
      </For>
    </span>
  );
}
