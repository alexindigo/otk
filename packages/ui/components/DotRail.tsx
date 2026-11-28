// SPDX-License-Identifier: LGPL-3.0-only
import "./DotRail.css" with { type: "text" };

/** A decorative trail; the caller owns the meaning of its motion. */
export default function DotRail(props: {
  state: "running" | "idle";
  flow?: "start" | "end";
  fade?: boolean;
  field?: boolean;
  sweep?: boolean;
  class?: string;
  lightClass?: string;
}) {
  return (
    <span
      class={["otk-dot-rail", props.class]}
      data-state={props.state}
      data-flow={props.flow ?? "end"}
      data-fade={props.fade || undefined}
      data-variant={props.field ? "field" : props.sweep ? "sweep" : undefined}
      aria-hidden="true"
    >
      <span class={["otk-dot-rail-light", props.lightClass]} />
    </span>
  );
}
