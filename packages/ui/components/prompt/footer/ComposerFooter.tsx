// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, type Element, Show } from "solid-js";
import ControlsGroup from "./ControlsGroup.tsx";
import SettingsGroup from "./SettingsGroup.tsx";
import "./ComposerFooter.css" with { type: "text" };

export default function ComposerFooter(
  props: ComponentProps<typeof ControlsGroup> & {
    settings: ComponentProps<typeof SettingsGroup>;
    collapsed: boolean;
    extensionActions?: Element;
  },
) {
  return (
    <>
      <Show when={props.extensionActions}>
        {(actions) => (
          <div
            class="otk-composer-extensions"
            role="group"
            aria-label="Composer extensions"
          >
            {actions()}
          </div>
        )}
      </Show>
      <div class={["otk-prompt-actions", { "is-collapsed": props.collapsed }]}>
        <SettingsGroup {...props.settings} />
        <ControlsGroup
          attach={props.attach}
          terminal={props.terminal}
          submit={props.submit}
        />
      </div>
    </>
  );
}
