// SPDX-License-Identifier: LGPL-3.0-only
import "./DotRail.css" with { type: "text" };
import {
  type AttentionRequest,
  attentionRequestKind,
  type ServerCheck,
} from "@otk/client";
import { createMemo, For, Show } from "solid-js";

/** A decorative trail; the caller owns the meaning of its motion. */
type RailInputs =
  & {
    flow?: "start" | "end";
    fade?: boolean;
    field?: boolean;
    class?: string;
    lightClass?: string;
  }
  & (
    | { variant: "check"; check: ServerCheck; state?: never; request?: never }
    | {
      variant: "arrival";
      request: AttentionRequest;
      state?: never;
      check?: never;
    }
    | {
      variant?: "execution";
      check?: never;
      request?: never;
      state: "running" | "idle" | "found";
    }
  );

export default function DotRail(props: RailInputs) {
  return <Rail {...props} />;
}

/** An execution transition carries evidence and never paints an idle line. */
export function ExecutionRail(
  props: { phase: "moving" | "stopping" | "ready" },
) {
  return (
    <Rail
      variant="execution"
      state={props.phase === "ready" ? "found" : "running"}
      flow={props.phase === "stopping" ? "start" : undefined}
    />
  );
}

function Rail(props: RailInputs) {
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
  const light = () => <span class={["otk-dot-rail-light", props.lightClass]} />;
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
      data-variant={props.variant ?? (props.field ? "field" : undefined)}
      data-request-kind={props.request && attentionRequestKind(props.request)}
      aria-hidden="true"
    >
      <Show when={props.request?.id} keyed fallback={light()}>
        {(_requestID) => light()}
      </Show>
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
