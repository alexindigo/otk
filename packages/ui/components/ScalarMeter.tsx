// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import "./ScalarMeter.css" with { type: "text" };

/** Scalar fill only. The publisher supplies the scale and accessible scope. */
export default function ScalarMeter(props: {
  variant: "context" | "usage";
  percent?: number;
  reading?: { label: string; description: string };
}) {
  return (
    <span
      class={props.variant === "context"
        ? "otk-context-bar"
        : "otk-usage-context-bar"}
      aria-hidden={props.variant === "usage" ? "true" : undefined}
      role={props.reading ? "meter" : undefined}
      aria-label={props.reading?.label}
      aria-valuemin={props.reading ? 0 : undefined}
      aria-valuemax={props.reading ? 100 : undefined}
      aria-valuenow={props.reading ? props.percent : undefined}
      aria-valuetext={props.reading?.description}
    >
      <Show when={props.percent !== undefined}>
        <span
          class="otk-scalar-fill"
          style={{ "--scalar-percent": props.percent }}
        />
      </Show>
    </span>
  );
}
