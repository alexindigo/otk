// SPDX-License-Identifier: LGPL-3.0-only
import {
  createContext,
  createEffect,
  createSignal,
  onCleanup,
  useContext,
} from "solid-js";
import { focusControl, hasLayoutBox } from "../../keyboard/focus.ts";

export interface RegisteredMenuItem {
  readonly element: HTMLButtonElement;
  label(): string;
  available(): boolean;
  focus(): void;
  activate(options?: { altKey?: boolean }): void;
}

export interface MenuPort {
  register(item: RegisteredMenuItem): () => void;
  tabIndex(element: () => HTMLButtonElement | undefined): 0 | -1;
  notifyFocus(element: HTMLButtonElement): void;
  notifyPointer(element: HTMLButtonElement): void;
  requestDismiss(origin?: "pointer" | "keyboard"): void;
  readonly dismissOnAction: boolean;
}

// Solid requires a non-undefined default for optional contexts.
export const MenuContext = createContext<MenuPort | null>(null);

/** Membership is explicit; DOM order and layout only qualify registered items. */
export function orderedMenuItems(
  root: HTMLElement,
  items: Iterable<RegisteredMenuItem>,
  visible: (element: HTMLButtonElement) => boolean = hasLayoutBox,
): RegisteredMenuItem[] {
  return [...items].filter((item) =>
    root.contains(item.element) && item.available() && visible(item.element)
  ).sort((a, b) => {
    const position = a.element.compareDocumentPosition(b.element);
    return position & 4 ? -1 : position & 2 ? 1 : 0;
  });
}

export function nextMenuTypeahead(
  items: readonly RegisteredMenuItem[],
  activeIndex: number,
  prefix: string,
): RegisteredMenuItem | undefined {
  return [...items.slice(activeIndex + 1), ...items.slice(0, activeIndex + 1)]
    .find((item) => item.label().trim().toLocaleLowerCase().startsWith(prefix));
}

/** One menu owns membership, roving state and its explicit dismissal policy. */
export function createMenuRegistry(options: {
  root(): HTMLElement | undefined;
  dismiss(origin?: "pointer" | "keyboard"): void;
  dismissOnAction?(): boolean;
  onItemChange?(): void;
  visible?(element: HTMLButtonElement): boolean;
}) {
  const [registered, setRegistered] = createSignal<RegisteredMenuItem[]>([]);
  const [active, setActive] = createSignal<HTMLButtonElement | undefined>(
    undefined,
    { equals: false },
  );
  let tracked: HTMLButtonElement | undefined;
  const items = () => {
    const root = options.root();
    return root ? orderedMenuItems(root, registered(), options.visible) : [];
  };
  const track = (element: HTMLButtonElement) => {
    if (!items().some((item) => item.element === element)) return;
    if (tracked === element) return;
    tracked = element;
    options.onItemChange?.();
  };
  const port: MenuPort = {
    register(item) {
      setRegistered((items) => [...items, item]);
      return () =>
        setRegistered((items) => items.filter((row) => row !== item));
    },
    tabIndex(element) {
      const current = active();
      const rows = items();
      const chosen = rows.find((item) => item.element === current) ?? rows[0];
      return chosen && chosen.element === element() ? 0 : -1;
    },
    notifyFocus(element) {
      if (!items().some((item) => item.element === element)) return;
      setActive(element);
      track(element);
    },
    notifyPointer: track,
    get dismissOnAction() {
      return options.dismissOnAction?.() ?? true;
    },
    requestDismiss(origin) {
      if (port.dismissOnAction) options.dismiss(origin);
    },
  };
  function itemFor(target: EventTarget | null) {
    return items().find((item) =>
      target === item.element ||
      target instanceof Node && item.element.contains(target)
    );
  }
  /** Keyboard ownership survives a registered item's loss of availability. */
  function owns(target: EventTarget | null): boolean {
    const root = options.root();
    return !!root && registered().some((item) =>
      root.contains(item.element) &&
      (target === item.element ||
        target instanceof Node && item.element.contains(target))
    );
  }
  function rove(item: RegisteredMenuItem | undefined) {
    setActive(item?.element);
    item?.focus();
  }
  function reset() {
    tracked = undefined;
    setActive(undefined);
  }
  return { port, items, itemFor, owns, rove, reset };
}

export interface MenuItemBinding {
  readonly role: "menuitem" | undefined;
  readonly class: string | undefined;
  ref(element: HTMLButtonElement): void;
  tabIndex(): 0 | -1 | undefined;
  onActivate(event: MouseEvent | KeyboardEvent): void;
}

/** Opt in at the consumer; outside a menu there is no behavior or presentation. */
export function useMenuItem(options: {
  label(): string;
  available?(): boolean;
  active?(): boolean;
  dismissOnActivate?: boolean;
}): MenuItemBinding | undefined {
  const menu = useContext(MenuContext);
  if (!menu) return;
  const [element, setElement] = createSignal<HTMLButtonElement>();
  const enabled = () => options.active?.() ?? true;
  createEffect(() => [element(), enabled()] as const, ([button, active]) => {
    if (!button || !active) return;
    onCleanup(menu.register({
      element: button,
      label: options.label,
      available: () => !button.disabled && (options.available?.() ?? true),
      focus: () => focusControl(button, { focusVisible: true }),
      activate: (options) => {
        if (options?.altKey) {
          button.dispatchEvent(
            new MouseEvent("click", {
              altKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
        } else button.click();
      },
    }));
  });
  return {
    get role() {
      return enabled() ? "menuitem" : undefined;
    },
    get class() {
      return enabled() ? "otk-menu-item" : undefined;
    },
    ref: setElement,
    tabIndex: () => enabled() ? menu.tabIndex(element) : undefined,
    onActivate(event) {
      if (
        enabled() && menu.dismissOnAction && (options.dismissOnActivate ?? true)
      ) {
        menu.requestDismiss(event.detail ? "pointer" : "keyboard");
      }
    },
  };
}
