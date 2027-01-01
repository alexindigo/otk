// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
  createMemo,
  createSignal,
  type Element,
  For,
  onSettled,
  Show,
} from "solid-js";
import {
  type ActionControl,
  type ActionOutcome,
  actionSuperseded,
  type ContextAction,
  contextGroups,
  type ContextTarget,
  errorFeedback,
  failureValue,
} from "@otk/client";
import { useCommandPorts } from "../keyboard/context.tsx";
import { optionHeld } from "../keyboard/keys.ts";
import Menu from "./surface/Menu.tsx";
import MenuItem, { type MenuItemFocus } from "./surface/MenuItem.tsx";
import type { PopoverControl } from "./surface/Popover.tsx";
import { commandRows } from "./list-presentation.ts";
import "./CommandMenu.css" with { type: "text" };

/** Shared hub projection, invocation and feedback for every command-menu entry. */
export default function CommandMenu(props: {
  label: string;
  class?: string;
  size?: "content" | "fit";
  trigger?: Element;
  tooltip?: string;
  triggerClass?: string;
  targets(): readonly ContextTarget[];
  optionHeld?(): boolean;
  onKeyUp?(event: KeyboardEvent): void;
  onFocusExit?(): void;
  control?(control: PopoverControl): void;
  beforeRun?(): void;
  onClose?(): void;
}): Element {
  const ports = useCommandPorts(), { commands } = ports;
  const [captured, setCaptured] = createSignal<readonly ContextTarget[]>();
  const [revision, setRevision] = createSignal(0);
  const [groups, setGroups] = createSignal<ContextAction[][]>([]);
  const rows = createMemo(() => commandRows(groups()));
  const invocation = (option = props.optionHeld?.()) => ({
    ...commands.context(),
    optionHeld: option,
  });
  const [armed, setArmed] = createSignal<{
    key: string;
    title: string;
    action: ContextAction;
  }>();
  const [pending, setPending] = createSignal<string>();
  let menu!: PopoverControl, generation = 0;
  const clear = () => {
    generation++;
    setCaptured(undefined);
    setGroups([]);
    setArmed(undefined);
    setPending(undefined);
    props.onClose?.();
  };
  const capture = () => {
    generation++;
    setArmed(undefined);
    setPending(undefined);
    const targets = props.targets();
    setCaptured(targets);
    const next = contextGroups(commands, targets, invocation());
    setGroups(next);
    return next.length > 0;
  };
  onSettled(() =>
    commands.subscribe(() => {
      // Registry churn only requests reprojection. The validity check below
      // owns disarming an action whose availability or confirmation changed.
      setRevision((value) => value + 1);
    })
  );
  createEffect(() => {
    revision();
    const targets = captured();
    return targets && contextGroups(commands, targets, invocation());
  }, (next) => {
    if (!next) return;
    setGroups(next);
    const active = armed();
    if (
      active &&
      !next.flat().some((item) =>
        item.key === active.key && item.confirm === active.title &&
        commands.sameContextOwner(active.action, item)
      )
    ) setArmed(undefined);
    if (!next.length) menu.close();
  });
  const run = async (
    action: ContextAction,
    focus: MenuItemFocus | undefined,
    withOption: boolean,
  ): Promise<ActionOutcome> => {
    const facts = { actionLabel: action.title };
    const refuse = (reason: string): ActionOutcome => ({
      kind: "refused",
      feedback: errorFeedback(reason, facts)!,
    });
    if (pending()) return refuse("A menu action is already in progress.");
    const current = generation;
    const context = invocation(withOption);
    const next = contextGroups(commands, captured() ?? [], context);
    setGroups(next);
    const item = next.flat().find((item) => item.key === action.key);
    if (!item || item.unavailable) {
      if (!next.length) menu.close();
      return refuse("This action is no longer available.");
    }
    if (
      item.confirm &&
      (armed()?.key !== item.key || armed()?.title !== item.confirm ||
        !commands.sameContextOwner(armed()!.action, item))
    ) {
      setArmed({ key: item.key, title: item.confirm, action: item });
      return { kind: "shown" };
    }
    setArmed(undefined);
    setPending(item.key);
    props.beforeRun?.();
    menu.activateOrigin?.();
    const origin = document.activeElement;
    onSettled(() => {
      // A command may hand focus to its consumer synchronously. Pending paint
      // owns only the invocation's old focus, never that newly focused control.
      if (
        current === generation && pending() &&
        (document.activeElement === origin ||
          document.activeElement === document.body)
      ) focus?.pending();
    });
    try {
      const result = await commands.runContext<unknown>(action, context);
      if (current === generation) menu.close(false);
      if (result === actionSuperseded) return { kind: "superseded" };
      return { kind: "shown" };
    } catch (cause) {
      // The command owner retains the occurrence even if its menu has closed.
      return {
        kind: "failed",
        feedback: failureValue(cause, facts) ||
          errorFeedback("The menu action did not complete.", facts)!,
      };
    } finally {
      if (current === generation) {
        setPending(undefined);
        onSettled(() => {
          if (current === generation) focus?.action();
        });
      }
    }
  };
  return (
    <Menu
      size={props.size}
      label={props.label}
      tooltip={props.tooltip}
      class={props.class}
      trigger={props.trigger}
      triggerClass={props.triggerClass}
      dismissOnAction={false}
      control={(control) => {
        menu = control;
        props.control?.({
          expanded: control.expanded,
          update: control.update,
          open: (anchor, reason) => {
            if (capture()) control.open(anchor, reason);
            else clear();
          },
          close: (restore, reason) => {
            control.close(restore, reason);
            clear();
          },
          contains: control.contains,
          activateOrigin: control.activateOrigin,
        });
      }}
      onOpen={() => {
        if (!captured() && !capture()) menu.close();
      }}
      onClose={clear}
      onItemChange={() => setArmed(undefined)}
      optionActivation={(button) => button.hasAttribute("data-context-option")}
      onKeyUp={props.onKeyUp}
      onFocusExit={props.onFocusExit}
    >
      <For each={rows()} keyed={false}>
        {(group) => (
          <div role="group">
            <For each={group()} keyed={(row) => row.action.key}>
              {(row) => {
                const action = () => row().action;
                let focus: MenuItemFocus | undefined;
                const control = {
                  get command() {
                    return action().id;
                  },
                  availability() {
                    const reason = action().unavailable;
                    return reason
                      ? { available: false, reason }
                      : { available: true };
                  },
                  // The reactive projection above already tracks registry changes.
                  subscribe: () => () => {},
                  run() {
                    return run(action(), focus, false);
                  },
                } satisfies ActionControl;
                const optionControl: ActionControl = {
                  ...control,
                  run: () => run(action(), focus, true),
                };
                return (
                  <>
                    <Show
                      when={row().separator}
                    >
                      <hr role="separator" />
                    </Show>
                    <MenuItem
                      kind="command"
                      label={armed()?.key === action().key
                        ? action().confirm ?? action().title
                        : action().title}
                      action={control}
                      hitAction={(event) =>
                        action().optionActivation && optionHeld(event)
                          ? optionControl
                          : control}
                      optionActivation={action().optionActivation}
                      tooltip={action().unavailable ?? action().tooltip}
                      labelSuffix={
                        <Show
                          when={action().optionActivation &&
                            action().unavailable}
                        >
                          {(reason) => (
                            <span aria-hidden="true">{` - ${reason()}`}</span>
                          )}
                        </Show>
                      }
                      commandName={commands.metadata(action().id)?.name}
                      destructive={action().destructive}
                      armed={armed()?.key === action().key}
                      pending={!!pending()}
                      showStatus={pending() === action().key}
                      focusVisible={() =>
                        ports.keyboard?.focusOwner.modality() === "pointer"
                          ? false
                          : undefined}
                      focusPort={(port) => focus = port}
                    />
                  </>
                );
              }}
            </For>
          </div>
        )}
      </For>
    </Menu>
  );
}
