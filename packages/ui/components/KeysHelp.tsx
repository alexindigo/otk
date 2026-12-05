// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./KeysHelp.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import { createSignal, For, onSettled, Show } from "solid-js";
import { comboFromEvent, type Keymap } from "../keyboard/keys.ts";
import {
  ownedCommand,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import FieldFeedback from "./FieldFeedback.tsx";
import ActionSlot from "./ActionSlot.tsx";
import type { DialogGuard } from "../registries/shell.ts";
export default function KeysHelp(props: {
  keymap: Keymap;
  ready: boolean;
  onSave(value: Record<string, string>): Promise<void>;
  onClose(): void;
  guard?(policy: DialogGuard): void;
}): import("solid-js").Element {
  const [revision, setRevision] = createSignal(0),
    [editing, setEditing] = createSignal(""),
    [error, setError] = createSignal(""),
    [pending, setPending] = createSignal(false);
  let active = true;
  props.guard?.({ dirty: () => !!editing() });
  let status: { focus(): void } | undefined, resetButton!: HTMLButtonElement;
  onSettled(() => {
    const release = props.keymap.subscribe(() => setRevision((n) => n + 1));
    return () => {
      active = false;
      release();
    };
  });
  const rows = () => {
    revision();
    return props.keymap.list();
  };
  const ports = useCommandPorts();
  const report = useOperationReporter();
  const save = async (value: Record<string, string>) => {
    if (pending() || !props.ready) return;
    setPending(true);
    onSettled(() => status?.focus());
    setError("");
    try {
      await props.onSave(value);
      if (active) setEditing("");
    } catch (error) {
      report(error, { actionLabel: "Saving keyboard shortcuts" });
    } finally {
      if (active) setPending(false);
    }
  };
  const rebind = ownedCommand(ports, {
    id: "keymap.rebind",
    title: "Rebind key",
    category: "Keys",
    arguments: {
      type: "object",
      properties: { id: { type: "string" }, key: { type: "string" } },
    },
    run: async (_ctx, input: { id: string; key: string }) => {
      const result = props.keymap.propose(input.id, input.key);
      if (result.conflict || result.error) {
        setError(result.error ?? `Conflicts with ${result.conflict}`);
        return;
      }
      await save(result.value!);
    },
  });
  const reset = ownedCommand(ports, {
    id: "keymap.reset",
    title: "Reset key",
    category: "Keys",
    arguments: { type: "string" },
    run: async (_ctx, id: string) => {
      const row = rows().find((row) => row.id === id);
      if (!row) return;
      const conflict = props.keymap.findConflict(id, row.defaultKey);
      if (conflict) {
        setError(`Conflicts with ${conflict}`);
        return;
      }
      const value = props.keymap.overrides();
      delete value[id];
      await save(value);
    },
  });
  const resetAll = ownedCommand(ports, {
    id: "keymap.reset.all",
    title: "Reset all keys",
    category: "Keys",
    run: () => save({}),
  });
  const capture = ownedCommand(ports, {
    id: "keymap.capture",
    title: "Capture shortcut",
    category: "Keys",
    arguments: { type: "string" },
    run: (_ctx, id: string) => {
      setError("");
      setEditing(id);
    },
  });
  const cancelCapture = ownedCommand(ports, {
    id: "keymap.capture.cancel",
    title: "Cancel shortcut capture",
    category: "Keys",
    run: () => setEditing(""),
  });
  onSettled(() =>
    ports.keyboard?.layer(
      "keymap.capture.cancel",
      () => !props.guard && !!editing(),
      35,
    )
  );
  return (
    <>
      <p class="otk-muted">
        Text fields keep their keys unless a binding opts in. Mod is Ctrl, or ⌘
        on macOS. Esc closes the top layer first.
      </p>
      <p class="otk-muted">
        Text fields keep the browser menu for spelling and dictionary actions.
        Elsewhere, right click opens the app context menu; Shift + right click
        keeps the browser menu. ContextMenu or Shift+F10 opens the focused
        item's menu. Arrow keys, Home, End and typing navigate app menu actions.
      </p>
      <ScrollRegion
        class={["otk-keys-list", { "is-pending": pending() }]}
      >
        <For each={rows()} keyed={(row) => row.id}>
          {(row) => (
            <div class="otk-keys-row" data-binding={row().id}>
              <span>
                {row().desc}
                <small>
                  {row().inPrompt ? "Also in prompt" : "Outside text fields"}
                </small>
              </span>
              <kbd>{props.keymap.formatShortcut(row().key) || "Unbound"}</kbd>
              <button
                {...tooltip(
                  `Shortcut for ${row().desc} - press a new binding to replace the current one.`,
                )}
                type="button"
                hidden={!props.ready}
                onClick={() => void capture(row().id)}
              >
                Rebind
              </button>
              <button
                {...tooltip(
                  `Shortcut for ${row().desc} - restore its default binding.`,
                )}
                type="button"
                hidden={!props.ready || !row().overridden}
                onClick={() => void reset(row().id)}
              >
                Reset
              </button>
              <Show when={editing() === row().id}>
                <input
                  autofocus
                  aria-label={`New key for ${row().desc}`}
                  placeholder="Press the new key"
                  readonly
                  onKeyDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Escape") {
                      if (props.guard) props.onClose();
                      else void cancelCapture();
                      return;
                    }
                    if (
                      ["Control", "Shift", "Alt", "Meta"].includes(event.key) ||
                      event.repeat || event.isComposing
                    ) return;
                    void rebind({ id: row().id, key: comboFromEvent(event) });
                  }}
                />
              </Show>
            </div>
          )}
        </For>
      </ScrollRegion>
      <ActionSlot
        class="otk-key-actions"
        pending={pending()}
        pendingLabel="Saving shortcuts..."
        control={(control) => status = control}
        focusAction={() => {
          if (resetButton.isConnected) resetButton.focus();
        }}
      >
        <button
          {...tooltip("Keyboard shortcuts - restore all default bindings.")}
          ref={(element) => resetButton = element}
          type="button"
          hidden={!props.ready}
          onClick={() => void resetAll()}
        >
          Reset all shortcuts
        </button>
      </ActionSlot>
      <FieldFeedback
        action
        validation={error()}
      />
    </>
  );
}
