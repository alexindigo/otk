// SPDX-License-Identifier: LGPL-3.0-only
import { commandHints } from "../keyboard/context.tsx";
import { tooltip } from "./tooltip.ts";
import {
  commandFailureFacts,
  errorFeedback,
  type FailureValue,
  failureValue,
} from "@otk/client";
import FeedbackStatus from "./FeedbackStatus.tsx";
import "./Palette.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { useCommandPorts } from "../keyboard/context.tsx";
export default function Palette(
  props: { onClose(): void },
): import("solid-js").Element {
  const ports = useCommandPorts();
  const { commands } = ports;
  const hints = commandHints(ports);
  const [query, setQuery] = createSignal(""),
    [revision, setRevision] = createSignal(0),
    [error, setError] = createSignal<FailureValue>("");
  let active = true;
  onSettled(() => {
    const release = commands.subscribe(() => setRevision((n) => n + 1));
    return () => {
      active = false;
      release();
    };
  });
  // Every row borrows the same discovery snapshot, including while a command
  // is pending and live context changes invalidate availability.
  const rows = createMemo(() => {
    revision();
    return commands.list().filter((row) => row.enabled).filter((row) =>
      `${row.cmd.title} ${row.cmd.category} ${row.cmd.name} ${
        row.cmd.aliases?.join(" ") ?? ""
      }`
        .toLowerCase().includes(query().toLowerCase())
    );
  });
  const invoke = async (id: string) => {
    const facts = commandFailureFacts({
      id,
      title: commands.metadata(id)?.title,
    });
    try {
      await commands.run(id, undefined, {
        ...commands.context(),
        origin: "palette",
      });
      if (active) props.onClose();
    } catch (error) {
      if (ports.failureOwned?.(error)) {
        if (active) props.onClose();
        return;
      }
      if (active) {
        setError(
          failureValue(error, facts),
        );
      }
    }
  };
  return (
    <>
      <input
        name="command-search"
        aria-label="Find a command"
        placeholder="Find a command..."
        autofocus
        value={query()}
        onInput={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            const row = rows()[0];
            if (row) void invoke(row.cmd.id);
          }
        }}
      />
      <ScrollRegion as="ul" class="otk-palette-list">
        <For each={rows()} keyed={(row) => row.cmd.id}>
          {(row) => (
            <li>
              <button
                type="button"
                {...tooltip(hints.tooltip(row().cmd.id))}
                data-command={row().cmd.id}
                data-command-name={row().cmd.name}
                data-otk-selection="vertical"
                {...selection({
                  kind: "candidate",
                  selected: rows()[0]?.cmd.id === row().cmd.id,
                })}
                onClick={() => void invoke(row().cmd.id)}
              >
                <SelectionContent class="otk-palette-content">
                  <span class="otk-control-grow">
                    <span class="otk-control-label">
                      {row().cmd.title}
                    </span>
                    <small>{row().cmd.category}</small>
                  </span>
                  <kbd>{hints.keys(row().cmd.id)}</kbd>
                </SelectionContent>
              </button>
            </li>
          )}
        </For>
      </ScrollRegion>
      <Show when={!rows().length}>
        <p class="otk-muted">No matching commands.</p>
      </Show>
      <Show when={error()}>
        <FeedbackStatus feedback={errorFeedback(error())} />
      </Show>
    </>
  );
}
