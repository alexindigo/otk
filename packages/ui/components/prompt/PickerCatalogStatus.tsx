// SPDX-License-Identifier: LGPL-3.0-only
import { Match, Show, Switch } from "solid-js";
import { PickerStatus } from "../ListPicker.tsx";
import { tooltip } from "../tooltip.ts";

export type PickerPhase =
  | "unsupported"
  | "first-loading"
  | "ready"
  | "refreshing"
  | "failed";
export function PickerCatalogStatus(props: {
  phase: PickerPhase;
  loadingCopy: string;
  selectable: boolean;
  onRetry(): void;
}) {
  const progress = () =>
    props.phase === "first-loading"
      ? props.loadingCopy
      : props.phase === "refreshing" && props.selectable
      ? "Updating..."
      : undefined;
  return (
    <PickerStatus role={progress() ? "status" : undefined}>
      <Switch>
        <Match when={progress()}>{progress()}</Match>
        <Match when={props.phase !== "unsupported"}>
          <Show when={!props.selectable}>
            <span>
              {props.phase === "failed"
                ? "Choices unavailable"
                : "No choices reported"}
            </span>
          </Show>
          <button
            type="button"
            {...tooltip(
              "Agent and model list - fetch a fresh copy of the catalog.",
            )}
            onClick={props.onRetry}
          >
            {props.selectable ? "Refresh" : "Retry"}
          </button>
        </Match>
      </Switch>
    </PickerStatus>
  );
}
