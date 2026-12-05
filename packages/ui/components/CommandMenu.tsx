// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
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
  type ContextAction,
  contextGroups,
  type ContextTarget,
} from "@otk/client";
import { commandHints, useCommandPorts } from "../keyboard/context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import { optionHeld } from "../keyboard/keys.ts";
import Menu from "./surface/Menu.tsx";
import type { PopoverControl } from "./surface/Popover.tsx";
import { commandRows } from "./list-presentation.ts";
import ActionSlot from "./ActionSlot.tsx";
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
  const hints = commandHints(ports);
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
    event: MouseEvent,
    focusPending: () => void,
    focusAction: () => void,
  ) => {
    if (pending()) return;
    const current = generation;
    const context = invocation(action.optionActivation && optionHeld(event));
    const next = contextGroups(commands, captured() ?? [], context);
    setGroups(next);
    const item = next.flat().find((item) => item.key === action.key);
    if (!item || item.unavailable) {
      if (!next.length) menu.close();
      return;
    }
    if (
      item.confirm &&
      (armed()?.key !== item.key || armed()?.title !== item.confirm ||
        !commands.sameContextOwner(armed()!.action, item))
    ) {
      setArmed({ key: item.key, title: item.confirm, action: item });
      return;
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
      ) focusPending();
    });
    try {
      await commands.runContext(action, context);
      if (current === generation) menu.close(false);
    } catch {
      // The command owner retains the occurrence even if its menu has closed.
    } finally {
      if (current === generation) {
        setPending(undefined);
        onSettled(() => {
          if (current === generation) focusAction();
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
                let focusStatus: (() => void) | undefined,
                  button!: HTMLButtonElement;
                const focusAction = () => {
                  focusControl(button, {
                    focusVisible:
                      ports.keyboard?.focusOwner.modality() === "pointer"
                        ? false
                        : undefined,
                  });
                };
                return (
                  <>
                    <Show
                      when={row().separator}
                    >
                      <hr role="separator" />
                    </Show>
                    <ActionSlot
                      class="otk-command-menu-row"
                      pending={!!pending()}
                      pendingLabel="Working..."
                      showStatus={pending() === action().key}
                      control={({ focus }) => focusStatus = focus}
                      focusAction={focusAction}
                    >
                      <button
                        ref={(element) => button = element}
                        type="button"
                        role="menuitem"
                        {...tooltip(
                          action().unavailable ?? hints.tooltip(action().id),
                        )}
                        aria-disabled={action().unavailable
                          ? "true"
                          : undefined}
                        data-context-command={action().id}
                        data-context-option={action().optionActivation
                          ? ""
                          : undefined}
                        data-context-command-name={commands.metadata(
                          action().id,
                        )
                          ?.name}
                        aria-busy={pending() === action().key
                          ? "true"
                          : undefined}
                        class={[
                          "otk-command-menu-button",
                          action().destructive ? "is-destructive" : "",
                          armed()?.key === action().key ? "is-armed" : "",
                        ].filter(Boolean).join(" ")}
                        onClick={(event) =>
                          !action().unavailable &&
                          void run(
                            action(),
                            event,
                            () => focusStatus?.(),
                            focusAction,
                          )}
                      >
                        <span class="otk-control-label">
                          {armed()?.key === action().key
                            ? action().confirm
                            : action().title}
                          <Show
                            when={action().optionActivation &&
                              action().unavailable}
                          >
                            {(reason) => (
                              <span aria-hidden="true">{` - ${reason()}`}</span>
                            )}
                          </Show>
                        </span>
                      </button>
                    </ActionSlot>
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
