// SPDX-License-Identifier: LGPL-3.0-only
import { adaptersNeedRestart, type PlaceInstanceStatus } from "@otk/client";
import type { AdapterSetting } from "@otk/protocol";
import { For, Show } from "solid-js";
import ExecutionStatus from "../components/ExecutionStatus.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";

export default function AdapterSettings(props: {
  items: readonly AdapterSetting[];
  pending(kind: string): boolean | undefined;
  statuses(kind: string): readonly PlaceInstanceStatus[];
  connected: boolean;
  set(kind: string, enabled: boolean): void;
}) {
  return (
    <section
      id="adapter-settings"
      class="otk-project-settings"
      aria-labelledby="adapter-settings-title"
    >
      <header>
        <h2 id="adapter-settings-title" tabindex="-1">Adapters</h2>
      </header>
      <Show when={adaptersNeedRestart(props.items)}>
        <p role="status" class="otk-muted">
          Changes take effect when OTK restarts.
        </p>
      </Show>
      <For
        each={props.items}
        keyed={function itemKey(row) {
          return row.kind;
        }}
      >
        {(item) => (
          <article>
            <SettingsToggle
              label={item().label}
              note={item().description}
              tooltip={item().description}
              role="switch"
              checked={props.pending(item().kind) ?? item().enabled}
              unsettled={props.pending(item().kind) !== undefined}
              disabled={item().locked || !props.connected}
              onChange={function change(value) {
                props.set(item().kind, value);
              }}
            />
            <Show when={item().locked}>
              <p>Set in configuration</p>
            </Show>
            <Show when={item().applied}>
              <For
                each={props.statuses(item().kind)}
                keyed={function instanceKey(row) {
                  return row.id;
                }}
              >
                {(row) => (
                  <ExecutionStatus status={row().status} word={row().text} />
                )}
              </For>
            </Show>
          </article>
        )}
      </For>
    </section>
  );
}
