// SPDX-License-Identifier: LGPL-3.0-only
import { commandHints } from "../keyboard/context.tsx";
import { tooltip } from "./tooltip.ts";
import "./Palette.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import PaneState from "./PaneState.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";
import { type CatalogOwner, catalogReadFeedback } from "@otk/client";
import SearchField from "./SearchField.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { useCommandPorts } from "../keyboard/context.tsx";
export default function Palette(
  props: {
    onClose(): void;
    catalog?(): CatalogOwner<unknown> | undefined;
    report?(cause: unknown): void;
    initialFocus?(control: HTMLElement): void;
  },
): import("solid-js").Element {
  const ports = useCommandPorts();
  const { commands } = ports;
  const hints = commandHints(ports);
  const [query, setQuery] = createSignal(""),
    [revision, setRevision] = createSignal(0);
  let active = true;
  onSettled(() => {
    const release = commands.subscribe(() => setRevision((n) => n + 1));
    return () => {
      active = false;
      release();
    };
  });
  const available = createMemo(() => {
    revision();
    return commands.availableCommands();
  });
  const status = () =>
    catalogReadFeedback(props.catalog?.(), "commands", props.report);
  // Search existing rows; changing the query does not recheck availability.
  const rows = createMemo(() => {
    const term = query().toLowerCase();
    return available().filter((row) =>
      `${row.title} ${row.category} ${row.name} ${row.aliases?.join(" ") ?? ""}`
        .toLowerCase().includes(term)
    );
  });
  const invoke = async (id: string) => {
    try {
      await commands.run(id, undefined, {
        ...commands.context(),
        origin: "palette",
      });
      if (active) props.onClose();
    } catch {
      // The command owner reports against its captured invocation.
    }
  };
  return (
    <div class="otk-palette">
      <SearchField
        textInput
        name="command-search"
        label="Find a command"
        placeholder="Find a command..."
        autofocus
        inputRef={(control) => props.initialFocus?.(control)}
        value={query()}
        onQuery={setQuery}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            const row = rows()[0];
            if (row) void invoke(row.id);
          }
        }}
      />
      <ScrollRegion
        as="ul"
        frameClass="otk-palette-list-frame"
        class="otk-palette-list"
      >
        <For each={rows()} keyed={(row) => row.id}>
          {(row) => (
            <li>
              <button
                type="button"
                {...tooltip(hints.tooltip(row().id))}
                data-command={row().id}
                data-command-name={row().name}
                data-otk-selection="vertical"
                {...selection({
                  kind: "candidate",
                  selected: rows()[0]?.id === row().id,
                })}
                onClick={() => void invoke(row().id)}
              >
                <SelectionContent class="otk-palette-content">
                  <span class="otk-control-grow">
                    <span class="otk-control-label">
                      {row().title}
                    </span>
                    <small>{row().category}</small>
                  </span>
                  <kbd>{hints.keys(row().id)}</kbd>
                </SelectionContent>
              </button>
            </li>
          )}
        </For>
      </ScrollRegion>
      <Show when={status()}>
        {(value) => <FeedbackStatus feedback={value()} compact />}
      </Show>
      <Show when={!rows().length && !status()}>
        <PaneState message="No matching commands." />
      </Show>
    </div>
  );
}
