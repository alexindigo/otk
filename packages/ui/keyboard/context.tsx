// SPDX-License-Identifier: LGPL-3.0-only
import {
  createContext,
  createSignal,
  createUniqueId,
  type Element,
  onCleanup,
  onSettled,
  useContext,
} from "solid-js";
import {
  type Command,
  type CommandArguments,
  type CommandDefinition,
  CommandHub,
} from "@otk/client";
import type { Keyboard } from "./dispatcher.ts";
import type { SelectionFocusGroup } from "./focus.ts";
export interface CommandPorts {
  commands: CommandHub;
  keyboard?: Keyboard;
  failureOwned?(cause: unknown): boolean;
}
// Solid 2 throws for an unset context. Null explicitly marks isolated controls.
const Context = createContext<CommandPorts | null>(null);
// Hint bookkeeping is private to this adapter, not part of the ports contract.
const hintRevisions = new WeakMap<CommandPorts, () => number>();
export function CommandProvider(
  props: CommandPorts & { children: Element },
): Element {
  const revision = observeHints(() => props);
  const ports: CommandPorts = {
    get commands() {
      return props.commands;
    },
    get keyboard() {
      return props.keyboard;
    },
    get failureOwned() {
      return props.failureOwned;
    },
  };
  hintRevisions.set(ports, revision);
  return <Context value={ports}>{props.children}</Context>;
}
function observeHints(ports: () => CommandPorts): () => number {
  const [revision, setRevision] = createSignal(0);
  onSettled(() => {
    const invalidate = () => setRevision((value) => value + 1);
    const stopKeys = ports().keyboard?.keymap.subscribe(invalidate);
    const stopCommands = ports().commands.subscribe(invalidate);
    invalidate();
    return () => {
      stopKeys?.();
      stopCommands();
    };
  });
  return revision;
}
export function useCommandPorts(): CommandPorts {
  return useContext(Context) ?? { commands: new CommandHub() };
}

/** Register this item's own selection and control; the shell decides when to move focus. */
export function selectionFocus(
  group: SelectionFocusGroup,
  selected: () => boolean,
  home: () => HTMLElement | undefined,
): (root: HTMLElement) => void {
  const owner = useCommandPorts().keyboard?.focusOwner;
  let release: (() => void) | undefined;
  onCleanup(() => release?.());
  return (root) => {
    release?.();
    release = owner?.item(root, { group, selected, home });
  };
}
/** Current shortcut presentation from the same command descriptors as menus. */
export function commandHints(ports: CommandPorts): {
  keys(id: string): string;
  title(id: string, label: string): string;
  tooltip(id: string): string | undefined;
} {
  const revision = hintRevisions.get(ports) ?? observeHints(() => ports);
  const keys = (id: string) => {
    revision();
    const values = ports.keyboard
      ? ports.keyboard.keymap.list().filter((row) => row.command === id).map((
        row,
      ) => row.key)
      : ports.commands.keys(id);
    return [...new Set(values.filter(Boolean))].map((key) =>
      key.split("+").map((part) => part === "Escape" ? "Esc" : part).join("+")
    ).join(" or ");
  };
  const title = (id: string, label: string) => {
    const hint = keys(id);
    return hint ? `${label} (${hint})` : label;
  };
  return {
    keys,
    title,
    tooltip: (id) => {
      revision();
      const command = ports.commands.metadata(id);
      return command && title(id, command.description ?? command.title);
    },
  };
}
/** Owner registers closures, exposes only ID invocation, releases on unmount. */
export function ownedCommand<A = void, R = void>(
  ports: CommandPorts,
  command: CommandDefinition<A, R>,
): OwnedCommand<A, R> {
  let mounted = false;
  onSettled(() => {
    const release = ports.commands.register<A, R>(command);
    mounted = true;
    return () => {
      mounted = false;
      release();
    };
  });
  return Object.assign(
    (args: A, context?: import("@otk/client").CommandContext) =>
      mounted
        ? ports.commands.run<R>(command.id, args, context)
        : Promise.reject(new Error(`Command owner inactive: ${command.id}`)),
    { commandId: command.id },
  );
}
type OwnedCommand<A, R> = {
  (args: A, context?: import("@otk/client").CommandContext): Promise<R>;
  readonly commandId: string;
};
/** Independently mountable controls get isolated, owner-scoped action IDs. */
export function ownedAction<A = void, R = void>(
  name: string,
  run: (args: A) => R | Promise<R>,
  ...configuration: [NoInfer<A>] extends [void] ? [
      options?: Pick<
        Command<NoInfer<A>, R>,
        | "context"
        | "enabled"
        | "availability"
        | "arguments"
        | "scope"
        | "description"
      >,
    ]
    : [
      options:
        & Pick<
          Command<NoInfer<A>, R>,
          | "context"
          | "enabled"
          | "availability"
          | "arguments"
          | "scope"
          | "description"
        >
        & { arguments: CommandArguments },
    ]
): OwnedCommand<A, R> {
  const options = configuration[0] ?? {};
  const instance = createUniqueId();
  return ownedCommand<A, R>(useCommandPorts(), {
    id: `${name}@${instance}`,
    name,
    instance,
    scope: "control",
    title: name,
    category: "Controls",
    ...options,
    run: (_ctx, args: A) => run(args),
  } as CommandDefinition<A, R>);
}
