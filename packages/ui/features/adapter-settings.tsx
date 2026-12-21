// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterToggleOutcome,
  AdapterUnprovenPrompt,
  PlaceInstanceStatus,
} from "@otk/client";
import type { AdapterSetting } from "@otk/protocol";
import { For, Show } from "solid-js";
import ActionButton from "../components/ActionButton.tsx";
import ExecutionStatus from "../components/ExecutionStatus.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import { ownedAction, useCommandPorts } from "../keyboard/context.tsx";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";

export interface AdapterUnprovenInput extends AdapterUnprovenPrompt {
  kind: string;
  enabled: boolean;
  pending(): boolean;
  confirm(): Promise<AdapterToggleOutcome>;
}

export function registerAdapterDialogs(dialogs: DialogRegistry): void {
  dialogs.register<AdapterUnprovenInput>({
    id: "adapter-unproven-confirm",
    size: "form",
    title: (input) => input.enabled ? "Switch adapter?" : "Turn off adapter?",
    pending: (input) => input.pending(),
    component: ({ input }) => (
      <>
        <p>{input.reason}</p>
        <p>
          Active work could not be verified. Only continue if you are sure
          nothing important is running on it.
        </p>
      </>
    ),
    actions: AdapterUnprovenActions,
  });
}

function AdapterUnprovenActions(props: DialogProps<AdapterUnprovenInput>) {
  const { input } = props;
  const { commands } = useCommandPorts();
  const confirm = ownedAction(
    "adapters.confirm-unproven",
    async function confirmToggle() {
      await input.confirm();
      props.close();
    },
    { enabled: () => !input.pending() },
  );
  const cancel = ownedAction("adapters.cancel-unproven", props.close, {
    enabled: () => !input.pending(),
  });
  const target = { label: "Adapter settings" };
  const confirmControl = commands.control(confirm.commandId, undefined, {
    target,
    shown: () => true, // The settings owner reports the result of the retry.
    unshown: "The adapter action did not run.",
    recovery: "Try changing the adapter setting again.",
  });
  const cancelControl = commands.control(cancel.commandId, undefined, {
    target,
    shown: () => true,
    unshown: "The adapter confirmation did not close.",
    recovery: "Try closing the adapter confirmation again.",
  });
  return (
    <>
      <ActionButton
        class="otk-pill"
        action={cancelControl}
        ref={props.initialFocus}
      >
        Cancel
      </ActionButton>
      <ActionButton
        class="otk-pill"
        action={confirmControl}
        appearance="primary"
        busy={input.pending()}
        pendingLabel="Saving adapter setting..."
      >
        {input.enabled ? "Switch anyway" : "Turn off anyway"}
      </ActionButton>
    </>
  );
}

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
