// SPDX-License-Identifier: LGPL-3.0-only
import {
  createContext,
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
  operationFailure,
} from "@otk/client";
import { type CommandPorts, observeCommandHints } from "./command-hints.ts";
import type { FailureFacts } from "@otk/protocol";
import type { SelectionFocusGroup } from "./focus.ts";
export { commandHints, type CommandPorts } from "./command-hints.ts";
// Solid 2 throws for an unset context. Null explicitly marks isolated controls.
const Context = createContext<CommandPorts | null>(null);
export function CommandProvider(
  props: CommandPorts & { children: Element },
): Element {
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
    get reportOperation() {
      return props.reportOperation;
    },
  };
  observeCommandHints(ports);
  return <Context value={ports}>{props.children}</Context>;
}
export function useCommandPorts(): CommandPorts {
  return useContext(Context) ?? { commands: new CommandHub() };
}

/** Browser-owned intent adapters capture target and action before awaiting. */
export function useOperationReporter(): (
  cause: unknown,
  facts?: FailureFacts,
  options?: {
    occurrence?: string;
    severity?: "recovery" | "quiet";
    taskID?: string;
  },
) => void {
  const { reportOperation } = useCommandPorts();
  return (cause, facts, options) =>
    reportOperation?.(operationFailure(cause, { ...options, facts }));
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
  run: (
    args: A,
    context: import("@otk/client").CommandContext,
  ) => R | Promise<R>,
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
    run: (context, args: A) => run(args, context),
  } as CommandDefinition<A, R>);
}
