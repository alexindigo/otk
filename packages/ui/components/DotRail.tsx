// SPDX-License-Identifier: LGPL-3.0-only
import "./DotRail.css" with { type: "text" };
import type { ServerCheck } from "@otk/client";
import { createMemo, For } from "solid-js";

/** A decorative trail; the caller owns the meaning of its motion. */
export default function DotRail(
  props:
    & {
      flow?: "start" | "end";
      fade?: boolean;
      field?: boolean;
      sweep?: boolean;
      class?: string;
      lightClass?: string;
    }
    & (
      | { variant: "check"; check: ServerCheck; state?: never }
      | { variant?: never; check?: never; state: "running" | "idle" }
    ),
) {
  const charge = createMemo(() => {
    const fact = props.check;
    if (fact?.kind !== "waiting") return;
    return {
      totalMs: fact.waitMs,
      elapsedMs: Math.min(
        fact.waitMs,
        Math.max(0, Date.now() - (fact.nextCheckAt - fact.waitMs)),
      ),
    };
  });
  return (
    <span
      class={["otk-dot-rail", props.class]}
      data-state={props.variant === "check"
        ? props.check.kind === "back"
          ? "found"
          : props.check.kind === "checking"
          ? "running"
          : "idle"
        : props.state}
      data-flow={props.flow ?? "end"}
      data-fade={props.fade || undefined}
      data-variant={props.variant ??
        (props.field ? "field" : props.sweep ? "sweep" : undefined)}
      aria-hidden="true"
    >
      <span class={["otk-dot-rail-light", props.lightClass]} />
      <For each={charge() ? [charge()!] : []}>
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
