// SPDX-License-Identifier: LGPL-3.0-only
import type { Plugins } from "@otk/client";
import { For, Show } from "solid-js";
import { SettingsToggle } from "../../components/PreferenceControls.tsx";
import ActionButton from "../../components/ActionButton.tsx";
import { fittedActionControl } from "../../components/fitted-action-control.ts";

export default function PluginsSettings(
  props: { owner: Plugins; server: string },
) {
  return (
    <section aria-label="Plugins">
      <h2>Plugins</h2>
      <p>{props.server}</p>
      <Show when={props.owner.catalog.tag === "loading"}>
        <p>Loading plugins...</p>
      </Show>
      <Show when={props.owner.catalog.tag === "unsupported"}>
        <p>This server does not support plugins.</p>
      </Show>
      <Show when={props.owner.catalog.tag === "failed"}>
        <p>Plugins could not be loaded.</p>
        <ActionButton
          action={fittedActionControl(() => ({
            run: () => {
              void props.owner.refresh();
            },
          }))}
          tooltip="Plugins - retry loading this server's plugin catalog."
        >
          Retry
        </ActionButton>
      </Show>
      <Show
        when={props.owner.catalog.tag === "ready" &&
          props.owner.catalog.value.userPluginsNotice}
      >
        {(notice) => <p role="status">{notice()}</p>}
      </Show>
      <Show
        when={props.owner.catalog.tag === "ready" &&
          props.owner.settings().length === 0}
      >
        <p>No plugins installed.</p>
      </Show>
      <For
        each={props.owner.settings()}
        keyed={(item) => `${item.source}:${item.pluginId}`}
      >
        {(plugin) => (
          <div>
            <SettingsToggle
              label={plugin().name}
              note={[
                plugin().overridesBuiltin
                  ? "User - overrides built-in"
                  : plugin().source === "builtin"
                  ? "Built-in"
                  : "User",
                plugin().version,
                plugin().description,
                `Capabilities: no network${
                  plugin().capabilities.sendPrompt ? ", send prompts" : ""
                }.`,
                plugin().paused
                  ? "Paused by approved user override."
                  : undefined,
                plugin().enabled ? `Status: ${plugin().status}.` : "Disabled.",
                plugin().lastError,
              ].filter(Boolean).join(" ")}
              tooltip={`${plugin().name} - enable or disable this plugin on ${props.server}.`}
              checked={plugin().requested ?? plugin().enabled}
              unsettled={plugin().requested !== undefined}
              disabled={!plugin().enabled && plugin().source === "user" &&
                props.owner.catalog.tag === "ready" &&
                !props.owner.catalog.value.userPluginsAllowed}
              onChange={(on) =>
                props.owner.setEnabled(plugin().source, plugin().pluginId, on)}
            />
          </div>
        )}
      </For>
    </section>
  );
}
