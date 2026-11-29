// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import type { WorkExtent } from "./work-log.ts";

/** The track describes the scale of a published extent, never an estimate. */
export default function WorkTimeBar(props: { extent: WorkExtent }) {
  return (
    <svg
      class="otk-work-axis"
      viewBox="0 0 100 6"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <rect class="otk-work-axis-track" width="100" height="6" rx="3" />
      <Show when={props.extent.thinking}>
        {(thought) => (
          <rect
            class="otk-work-axis-thought"
            x={thought().x}
            width={thought().width}
            height="6"
          />
        )}
      </Show>
      <rect
        class="otk-work-axis-run"
        x={props.extent.x}
        width={props.extent.width}
        height="6"
        rx="3"
      />
    </svg>
  );
}
