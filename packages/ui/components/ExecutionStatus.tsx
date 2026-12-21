// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import ActionButton from "./ActionButton.tsx";
import { ExecutionLed } from "./ConnectionLight.tsx";
import { ExecutionRail } from "./DotRail.tsx";
import {
  effectiveExecutionStatus,
  type ExecutionDisplayStatus,
  executionStatuses,
} from "./execution-status.ts";
import { fittedActionControl } from "./fitted-action-control.ts";
import "./ExecutionStatus.css" with { type: "text" };

export {
  effectiveExecutionStatus,
  type ExecutionDisplayStatus,
  executionStatuses,
};

export default function ExecutionStatus(props: {
  status: keyof typeof executionStatuses;
  word?: string;
  meta?: string;
  help?: string;
  onClick?(): void;
}) {
  const status = () => executionStatuses[props.status];
  const rail = () => {
    const value = status();
    return "rail" in value ? value.rail : undefined;
  };
  const body = () => (
    <>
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
    </>
  );
  return (
    <Show
      when={props.onClick}
      fallback={
        <div
          class="otk-execution-status"
          data-status={props.status}
          role="status"
        >
          {body()}
        </div>
      }
    >
      <ActionButton
        action={fittedActionControl(() => ({
          run: () => props.onClick?.(),
        }))}
        class="otk-execution-status otk-execution-status-button"
        tooltip={props.help}
        attributes={{
          "data-status": props.status,
        }}
      >
        {body()}
      </ActionButton>
    </Show>
  );
}
