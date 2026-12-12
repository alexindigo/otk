// SPDX-License-Identifier: LGPL-3.0-only
import type { ExecutionProfileStatus } from "@otk/protocol";
import { Show } from "solid-js";
import { ExecutionLed } from "./ConnectionLight.tsx";
import { ExecutionRail } from "./DotRail.tsx";
import "./ExecutionStatus.css" with { type: "text" };

export const executionStatuses = {
  "not-started": { word: "Not started", led: "disconnected" },
  stopped: { word: "Stopped", led: "disconnected" },
  starting: { word: "Starting...", led: "connecting", rail: "running" },
  running: { word: "Running", led: "connected" },
  reconnecting: { word: "Reconnecting...", led: "connecting", rail: "running" },
  stopping: {
    word: "Stopping...",
    led: "connecting",
    rail: "running",
    flow: "start",
  },
  "needs-recovery": { word: "Needs recovery", led: "error" },
  error: { word: "Couldn't start", led: "error" },
  unavailable: { word: "Not available here", led: undefined },
  ready: { word: "Running", led: "connected", rail: "found" },
} as const satisfies Record<ExecutionProfileStatus | "ready" | "unavailable", {
  word: string;
  led: "disconnected" | "connecting" | "connected" | "error" | undefined;
  rail?: "running" | "found";
  flow?: "start";
}>;

export default function ExecutionStatus(props: {
  status: keyof typeof executionStatuses;
  word?: string;
  meta?: string;
}) {
  const status = () => executionStatuses[props.status];
  const rail = () => {
    const value = status();
    return "rail" in value ? value.rail : undefined;
  };
  return (
    <div class="otk-execution-status" data-status={props.status} role="status">
      <Show
        when={rail()}
        fallback={
          <Show when={status().led}>
            {(led) => (
              <span class="otk-execution-status-led">
                <ExecutionLed state={led()} />
              </span>
            )}
          </Show>
        }
      >
        {(line) => (
          <span class="otk-execution-line">
            <ExecutionRail
              phase={line() === "found"
                ? "ready"
                : props.status === "stopping"
                ? "stopping"
                : "moving"}
            />
          </span>
        )}
      </Show>
      <span class="otk-execution-readout">
        <span class="otk-control-label otk-execution-word">
          {props.word ?? status().word}
        </span>
        <Show when={props.meta}>
          <span class="otk-control-label otk-execution-meta">{props.meta}</span>
        </Show>
      </span>
    </div>
  );
}
