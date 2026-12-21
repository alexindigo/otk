// SPDX-License-Identifier: LGPL-3.0-only
import "./VisualSettings.css" with { type: "text" };
import { TEXT_SIZES, type TextSize } from "@otk/client";
import { Show } from "solid-js";
import PreferenceControls, {
  type PreferenceControlsProps,
  PreferenceSegments,
} from "./PreferenceControls.tsx";
const sizes = TEXT_SIZES.map((value) => ({ value, label: `${value}%` }));
export default function VisualSettings(
  props: PreferenceControlsProps & {
    textSize?: { value(): TextSize; set(value: TextSize): void };
  },
): import("solid-js").Element {
  return (
    <section class="otk-visual-settings" aria-label="Appearance settings">
      <h2>Appearance</h2>
      <PreferenceControls
        prefs={props.prefs}
        ready={props.ready}
        registry={props.registry}
        status={props.status}
        onSet={props.onSet}
        group="appearance"
        firstRow={
          <Show when={props.textSize}>
            {(owner) => (
              <PreferenceSegments
                label="Text size"
                description="Change the size of text in OTK."
                value={owner().value()}
                options={sizes}
                onValue={owner().set}
              />
            )}
          </Show>
        }
      />
      <p class="otk-muted">
        Reduced colours uses status shapes. Animations also stop when your
        system requests reduced motion.
      </p>
    </section>
  );
}
