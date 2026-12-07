// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onCleanup, onSettled } from "solid-js";
import type { ContextTarget } from "@otk/client";
import { useCommandPorts } from "../keyboard/context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import { localKeyboard } from "../keyboard/ownership.ts";
import { optionHeld } from "../keyboard/keys.ts";
import {
  browserContextTargets,
  nativeTextContext,
  registerBrowserContextCommands,
} from "../features/context-menu.ts";
import {
  contextMenuOrigin,
  contextTargets,
  declaresContextTarget,
} from "./context-target.ts";
import CommandMenu from "./CommandMenu.tsx";
import {
  anchorBounds,
  type PointAnchor,
  type PopoverControl,
  type PopoverOpenReason,
} from "./surface/Popover.tsx";

/** Translate a completed long press into the same mouse-context intent. */
export function contextMenuAtCenter(origin: HTMLElement) {
  const { left, top, width, height } = anchorBounds(origin);
  origin.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      composed: true,
      cancelable: true,
      button: 2,
      clientX: left + width / 2,
      clientY: top + height / 2,
    }),
  );
}

/** One listener owner per shell. Targets declare data; commands own behavior. */
export default function ContextMenu(
  props: {
    root: HTMLElement;
    control?(openFor: (element: HTMLElement) => void): void;
  },
): import("solid-js").Element {
  const { commands, keyboard: dispatcher } = useCommandPorts();
  let targets: ContextTarget[] = [];
  const [option, setOption] = createSignal(false);
  const updateOption = (event: KeyboardEvent) => setOption(optionHeld(event));
  let menu!: PopoverControl, returnFocus = () => {};
  let retained: (() => void)[] = [];
  const releaseOrigin = () => {
    for (const release of retained) release();
    retained = [];
  };
  onCleanup(releaseOrigin);
  onCleanup(registerBrowserContextCommands(commands));
  const open = (
    path: EventTarget[],
    reason: PopoverOpenReason,
    anchor: PointAnchor,
  ) => {
    menu.close(false);
    releaseOrigin();
    const { origin, returnTo: focused } = anchor;
    targets = focused === document.body && reason === "keyboard"
      ? []
      : browserContextTargets(
        path,
        (node, point) => contextTargets([node], point),
        reason === "pointer" ? anchor : undefined,
      );
    returnFocus = () => {
      const options = {
        focusVisible:
          (dispatcher?.focusOwner.modality() ?? reason) === "keyboard",
      };
      if (dispatcher) {
        dispatcher.focusOwner.surfaceClosed(focused, options);
      } else focusControl(focused, options);
    };
    origin.dispatchEvent(
      new CustomEvent("otk-context-retain", {
        bubbles: true,
        detail: { release: retained },
      }),
    );
    menu.open(anchor, reason);
  };
  const openFor = (
    origin: HTMLElement,
    focused: HTMLElement | null = origin,
  ) => {
    if (!props.root.contains(origin)) return;
    const path: HTMLElement[] = [];
    for (
      let node: HTMLElement | null = origin;
      node;
      node = node.parentElement
    ) {
      path.push(node);
      if (node === props.root) break;
    }
    const { left, top, width, height } = anchorBounds(origin);
    open(path, "keyboard", {
      x: left,
      y: top,
      // Placed at the focused element, anchored to its target's owner.
      origin: contextMenuOrigin(path, declaresContextTarget) ?? origin,
      returnTo: focused,
      width: origin === props.root ? 0 : width,
      height: origin === props.root ? 0 : height,
    });
  };
  onSettled(() => {
    const root = props.root;
    props.control?.(openFor);
    let rightPressed = false, pending: (() => void) | undefined;
    let opening: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      const invoke = pending;
      pending = undefined;
      clearTimeout(opening);
      // Native auto-popover light-dismiss finishes with pointerup. Open in the
      // following task, so the invoking gesture cannot dismiss its own menu.
      if (invoke) opening = setTimeout(invoke, 0);
    };
    const press = (event: PointerEvent) => {
      if (event.button === 2) {
        rightPressed = true;
        pending = undefined;
        clearTimeout(opening);
      }
    };
    const release = (event: PointerEvent) => {
      if (event.button !== 2) return;
      rightPressed = false;
      finish();
    };
    const pointer = (event: MouseEvent) => {
      if (event.shiftKey) return;
      setOption(optionHeld(event));
      // A registered touch gesture may own the long press, not the menu.
      // Its completion may request this same menu with a plain MouseEvent.
      const { sourceCapabilities } = event as MouseEvent & {
        sourceCapabilities?: { firesTouchEvents: boolean } | null;
      };
      if (
        (event instanceof PointerEvent && event.pointerType === "touch" ||
          sourceCapabilities?.firesTouchEvents) &&
        event.composedPath().some((node) =>
          node instanceof HTMLElement &&
          node.hasAttribute("data-defer-touch-menu")
        )
      ) {
        event.preventDefault();
        return;
      }
      if (nativeTextContext(event.composedPath())) {
        pending = undefined;
        clearTimeout(opening);
        menu.close(false);
        return;
      }
      event.preventDefault();
      if (event.target instanceof Node && menu.contains(event.target)) return;
      const focused = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      const path = event.composedPath(), x = event.clientX, y = event.clientY;
      const origin = contextMenuOrigin(
        path.filter((node): node is HTMLElement => node instanceof HTMLElement),
        declaresContextTarget,
      ) ?? props.root;
      pending = () =>
        open(path, "pointer", { x, y, origin, returnTo: focused });
      if (!rightPressed) finish();
    };
    const keyboard = (event: KeyboardEvent) => {
      updateOption(event);
      if (
        event.isComposing || event.repeat || event.defaultPrevented ||
        localKeyboard(event.target)
      ) return;
      if (
        event.key !== "ContextMenu" &&
        !(event.key === "F10" && event.shiftKey && !event.ctrlKey &&
          !event.altKey && !event.metaKey)
      ) return;
      const focused = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      if (focused && focused !== document.body && !root.contains(focused)) {
        return;
      }
      if (nativeTextContext(event.composedPath())) {
        pending = undefined;
        clearTimeout(opening);
        menu.close(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      pending = undefined;
      clearTimeout(opening);
      const origin = focused && focused !== document.body ? focused : root;
      openFor(origin, focused);
    };
    const cancel = () => {
      rightPressed = false;
      pending = undefined;
      clearTimeout(opening);
    };
    root.addEventListener("contextmenu", pointer, true);
    root.addEventListener("pointerdown", press, true);
    root.addEventListener("pointerup", release, true);
    root.addEventListener("pointercancel", cancel, true);
    document.addEventListener("keydown", keyboard, true);
    return () => {
      root.removeEventListener("contextmenu", pointer, true);
      root.removeEventListener("pointerdown", press, true);
      root.removeEventListener("pointerup", release, true);
      root.removeEventListener("pointercancel", cancel, true);
      document.removeEventListener("keydown", keyboard, true);
      clearTimeout(opening);
    };
  });
  return (
    <CommandMenu
      label="Context menu"
      size="fit"
      class="otk-context-menu"
      targets={() => targets}
      optionHeld={option}
      onKeyUp={updateOption}
      onFocusExit={() => setOption(false)}
      beforeRun={() => returnFocus()}
      control={(control) => {
        menu = control;
      }}
      onClose={() => {
        releaseOrigin();
        targets = [];
        returnFocus = () => {};
      }}
    />
  );
}
