// SPDX-License-Identifier: LGPL-3.0-only
import "./Menu.css" with { type: "text" };
import { createMemo, type Element, onSettled } from "solid-js";
import Popover, {
  type PopoverControl,
  type PopoverOpenReason,
} from "./Popover.tsx";
import { focusControl, hasLayoutBox } from "../../keyboard/focus.ts";
import { menuKeyAllowed } from "../../keyboard/keys.ts";
import type { UnsettledPaint } from "../Unsettled.tsx";
import {
  createMenuRegistry,
  MenuContext,
  nextMenuTypeahead,
  useMenuItem,
} from "./menu-registry.ts";
import { createSignal, useContext } from "solid-js";

export default function Menu(props: {
  label: string;
  triggerLabel?: string;
  tooltip?: string;
  title?: string;
  titleAction?: (bind: (button: HTMLElement) => void) => Element;
  size?: "content" | "fit";
  place?: "bounds-end";
  trigger?: Element;
  triggerClass?: string;
  triggerOn?: boolean;
  triggerUnsettled?: UnsettledPaint;
  class?: string;
  control?(control: PopoverControl): void;
  dismissOnAction?: boolean;
  onClose?(): void;
  onOpen?(reason: PopoverOpenReason): void;
  /** An actual pointer/focus transition between rows, never repeated motion. */
  onItemChange?(): void;
  optionActivation?(button: HTMLButtonElement): boolean;
  onKeyUp?(event: KeyboardEvent): void;
  onFocusExit?(): void;
  status?: Element;
  children: Element;
}): Element {
  let popover!: PopoverControl;
  const [root, setRoot] = createSignal<HTMLDivElement>();
  const parentMenu = useContext(MenuContext);
  const triggerItem = useMenuItem({
    label: () => props.label,
    dismissOnActivate: false,
  });
  const registry = createMenuRegistry({
    root,
    dismissOnAction: () => props.dismissOnAction ?? true,
    dismiss: (origin) => {
      popover.close(undefined, origin);
      parentMenu?.requestDismiss(origin);
    },
    onItemChange: () => props.onItemChange?.(),
  });
  const { items, rove } = registry;
  let titleButton: HTMLElement | undefined;
  const titleControl = () =>
    titleButton instanceof HTMLButtonElement && !titleButton.disabled &&
      hasLayoutBox(titleButton)
      ? titleButton
      : undefined;
  let query = "", typedAt = 0;
  const track = (target: EventTarget | null) => {
    const item = registry.itemFor(target);
    if (item) registry.port.notifyPointer(item.element);
  };
  const titleAction = createMemo(() => props.titleAction);
  const titleContent = createMemo(() => {
    const render = titleAction();
    return render
      ? (
        <div
          onKeyDown={(event) => {
            if (event.key !== "Tab" || event.target !== titleControl()) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (event.shiftKey) {
              const rows = items();
              const item = rows.find((row) =>
                registry.port.tabIndex(() =>
                  row.element
                ) === 0
              ) ?? rows[0];
              if (item) {
                rove(item);
                return;
              }
            }
            popover.close(undefined, "keyboard");
          }}
        >
          {render((button) => {
            titleButton = button;
          })}
        </div>
      )
      : undefined;
  });
  return (
    <Popover
      label={props.label}
      triggerLabel={props.triggerLabel}
      tooltip={props.tooltip}
      title={props.title}
      titleAction={titleContent()}
      trigger={props.trigger}
      triggerClass={[props.triggerClass, triggerItem?.class].filter(Boolean)
        .join(" ")}
      triggerRole={triggerItem?.role}
      triggerTabIndex={triggerItem?.tabIndex()}
      triggerRef={triggerItem?.ref}
      triggerOn={props.triggerOn}
      triggerUnsettled={props.triggerUnsettled}
      size={props.size ?? "content"}
      place={props.place}
      density="menu"
      class={`otk-menu ${props.class ?? ""}`}
      control={(control) => {
        popover = control;
        props.control?.(control);
      }}
      onOpen={(reason) => {
        props.onOpen?.(reason);
        query = "";
        typedAt = 0;
        registry.reset();
        onSettled(() => {
          const title = reason === "keyboard" ? titleControl() : undefined;
          const first = reason === "keyboard" ? items()[0] : undefined;
          rove(first);
          if (!first) focusControl(title ?? root(), { focusVisible: !!title });
        });
      }}
      onClose={props.onClose}
    >
      <div
        class="otk-menu-items"
        role="menu"
        aria-label={props.label}
        tabindex={-1}
        ref={setRoot}
        onFocusIn={(event) => {
          track(event.target);
          const item = registry.itemFor(event.target);
          if (item) registry.port.notifyFocus(item.element);
        }}
        onPointerMove={(event) => track(event.target)}
        onPointerDown={(event) => track(event.target)}
        onKeyUp={props.onKeyUp}
        onFocusOut={(event) => {
          if (!root()?.contains(event.relatedTarget as Node | null)) {
            props
              .onFocusExit?.();
          }
        }}
        onKeyDown={(event) => {
          if (event.target !== root() && !registry.itemFor(event.target)) {
            return;
          }
          const rows = items(),
            at = rows.findIndex((row) =>
              row.element === document.activeElement
            );
          const active = rows[at];
          if (
            !menuKeyAllowed(
              event,
              !!active && props.optionActivation?.(active.element),
            )
          ) return;
          if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            const next = event.key === "Home"
              ? 0
              : event.key === "End"
              ? rows.length - 1
              : at < 0
              ? (event.key === "ArrowUp" ? rows.length - 1 : 0)
              : (at + (event.key === "ArrowUp" ? -1 : 1) + rows.length) %
                rows.length;
            rove(rows[next]);
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) return;
            active?.activate({ altKey: event.altKey });
          } else if (event.key === "Tab") {
            event.preventDefault();
            event.stopPropagation();
            const title = event.shiftKey ? undefined : titleControl();
            if (title) focusControl(title, { focusVisible: true });
            else popover.close(undefined, "keyboard");
          } else if (event.key.length === 1 && event.key !== " ") {
            event.preventDefault();
            event.stopPropagation();
            const now = performance.now(),
              letter = event.key.toLocaleLowerCase();
            query = now - typedAt > 700 ? letter : query + letter;
            typedAt = now;
            const prefix = [...query].every((char) => char === letter)
              ? letter
              : query;
            rove(
              nextMenuTypeahead(rows, at, prefix) ?? rows[at],
            );
          }
        }}
      >
        <MenuContext value={registry.port}>{props.children}</MenuContext>
      </div>
      {props.status}
    </Popover>
  );
}
