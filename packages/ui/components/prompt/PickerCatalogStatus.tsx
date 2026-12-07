// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import { PickerStatus } from "../ListPicker.tsx";
import { tooltip } from "../tooltip.ts";
import { pickerCatalogStatus, type PickerPhase } from "./composer-rules.ts";

export type { PickerPhase } from "./composer-rules.ts";
export function PickerCatalogStatus(props: {
  phase: PickerPhase;
  loadingCopy: string;
  selectable: boolean;
  onRetry(): void;
}) {
  const status = () =>
    pickerCatalogStatus(props.phase, props.selectable, props.loadingCopy);
  return (
    <PickerStatus>
      <span role="status" hidden={!status().text}>{status().text}</span>
      <Show when={status().action}>
        {(action) => (
          <button
            type="button"
            {...tooltip(
              "Agent and model list - fetch a fresh copy of the catalog.",
            )}
            onClick={props.onRetry}
          >
            {action()}
          </button>
        )}
      </Show>
    </PickerStatus>
  );
}
