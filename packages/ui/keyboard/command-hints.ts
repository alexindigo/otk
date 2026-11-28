// SPDX-License-Identifier: LGPL-3.0-only
import type { CommandHub, OperationReportPort } from "@otk/client";
import { createSignal, onSettled } from "solid-js";
import type { Keyboard } from "./dispatcher.ts";
import { formatShortcut } from "./keys.ts";

export interface CommandPorts {
  commands: CommandHub;
  keyboard?: Keyboard;
  failureOwned?(cause: unknown): boolean;
  reportOperation?: OperationReportPort;
}

// Hint bookkeeping is private to this adapter, not part of the ports contract.
const hintRevisions = new WeakMap<CommandPorts, () => number>();
export function observeCommandHints(ports: CommandPorts): void {
  hintRevisions.set(ports, observeHints(ports));
}

function observeHints(ports: CommandPorts): () => number {
  const [revision, setRevision] = createSignal(0);
  onSettled(() => {
    const invalidate = () => setRevision((value) => value + 1);
    const stopKeys = ports.keyboard?.keymap.subscribe(invalidate);
    const stopCommands = ports.commands.subscribe(invalidate);
    invalidate();
    return () => {
      stopKeys?.();
      stopCommands();
    };
  });
  return revision;
}

/** Current shortcut presentation from the same command descriptors as menus. */
export function commandHints(ports: CommandPorts): {
  format(key: string): string;
  keys(id: string): string;
  title(id: string, label: string): string;
  tooltip(id: string): string | undefined;
} {
  const revision = hintRevisions.get(ports) ?? observeHints(ports);
  const format = (key: string) =>
    ports.keyboard?.keymap.formatShortcut(key) ?? formatShortcut(key);
  const keys = (id: string) => {
    revision();
    const keymap = ports.keyboard?.keymap;
    const values = keymap
      ? keymap.list().filter((row) => row.command === id).map((row) => row.key)
      : ports.commands.keys(id);
    return [...new Set(values.filter(Boolean))].map(format).join(" or ");
  };
  const title = (id: string, label: string) => {
    const hint = keys(id);
    return hint ? `${label} (${hint})` : label;
  };
  return {
    format,
    keys,
    title,
    tooltip: (id) => {
      revision();
      const command = ports.commands.metadata(id);
      return command && title(id, command.description ?? command.title);
    },
  };
}
