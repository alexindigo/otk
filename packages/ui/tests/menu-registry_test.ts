// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createRoot } from "solid-js";
import {
  createMenuRegistry,
  nextMenuTypeahead,
  orderedMenuItems,
  type RegisteredMenuItem,
  useMenuItem,
} from "../components/surface/menu-registry.ts";

function fixture() {
  const elements: HTMLButtonElement[] = [];
  const hidden = new Set<HTMLButtonElement>();
  const unavailable = new Set<HTMLButtonElement>();
  const focused: string[] = [];
  const activated: unknown[] = [];
  function item(label: string): RegisteredMenuItem {
    const element = {
      compareDocumentPosition(other: HTMLButtonElement) {
        return elements.indexOf(element) < elements.indexOf(other) ? 4 : 2;
      },
    } as HTMLButtonElement;
    elements.push(element);
    return {
      element,
      label: () => label,
      available: () => !unavailable.has(element),
      focus: () => focused.push(label),
      activate: (options) => activated.push({ label, options }),
    };
  }
  const root = {
    contains: (element: HTMLButtonElement) => elements.includes(element),
  } as unknown as HTMLElement;
  const visible = (element: HTMLButtonElement) => !hidden.has(element);
  return {
    elements,
    hidden,
    unavailable,
    focused,
    activated,
    root,
    visible,
    item,
  };
}

Deno.test("menu registry orders explicit members by DOM, filtering unavailable, hidden and detached items", () => {
  const f = fixture();
  const a = f.item("Alpha"), b = f.item("Beta"), c = f.item("Charlie");
  assertEquals(orderedMenuItems(f.root, [c, a, b], f.visible), [a, b, c]);
  f.unavailable.add(b.element);
  f.hidden.add(c.element);
  assertEquals(orderedMenuItems(f.root, [c, b, a], f.visible), [a]);
  f.elements.splice(f.elements.indexOf(a.element), 1);
  assertEquals(orderedMenuItems(f.root, [a, b, c], f.visible), []);
});

Deno.test("menu typeahead wraps and uses supplied labels, not private rendered text", () => {
  const f = fixture();
  const a = f.item(" Alpha "), b = f.item("Beta"), c = f.item("Alpine");
  const rows = [a, b, c];
  assertEquals(nextMenuTypeahead(rows, 0, "al"), c);
  assertEquals(nextMenuTypeahead(rows, 2, "al"), a);
  assertEquals(nextMenuTypeahead(rows, -1, "b"), b);
  assertEquals(nextMenuTypeahead(rows, 0, "private"), undefined);
  assertEquals(nextMenuTypeahead([], -1, "a"), undefined);
});

Deno.test("menu registry owns roving focus, ignores private controls, and falls back after removal", () => {
  createRoot((dispose) => {
    try {
      const f = fixture();
      const a = f.item("Alpha"),
        b = f.item("Beta"),
        privateItem = f.item("Private");
      let changes = 0;
      const registry = createMenuRegistry({
        root: () => f.root,
        visible: f.visible,
        dismiss() {},
        onItemChange: () => changes++,
      });
      registry.port.register(b);
      const removeA = registry.port.register(a);
      assertEquals(registry.items(), [a, b]);
      assertEquals(registry.port.tabIndex(() => a.element), 0);
      assertEquals(registry.port.tabIndex(() => b.element), -1);
      registry.port.notifyFocus(privateItem.element);
      registry.port.notifyPointer(privateItem.element);
      assertEquals(changes, 0);
      registry.port.notifyFocus(b.element);
      registry.port.notifyPointer(b.element);
      assertEquals(changes, 1);
      assertEquals(registry.port.tabIndex(() => b.element), 0);
      assertEquals(registry.port.tabIndex(() => a.element), -1);
      registry.rove(a);
      assertEquals(f.focused, ["Alpha"]);
      assertEquals(registry.port.tabIndex(() => a.element), 0);
      removeA();
      assertEquals(registry.port.tabIndex(() => b.element), 0);
      f.unavailable.add(b.element);
      assertEquals(registry.port.tabIndex(() => b.element), -1);
      f.unavailable.clear();
      registry.reset();
      assertEquals(registry.port.tabIndex(() => b.element), 0);
      registry.rove(undefined);
      assertEquals(f.focused, ["Alpha"]);
    } finally {
      dispose();
    }
  });
});

Deno.test("menu registry requests dismissal only through its explicit policy", () => {
  createRoot((dispose) => {
    try {
      let dismiss = true;
      const origins: unknown[] = [];
      const registry = createMenuRegistry({
        root: () => undefined,
        dismiss: (origin) => origins.push(origin),
        dismissOnAction: () => dismiss,
      });
      assertEquals(registry.items(), []);
      registry.port.requestDismiss("pointer");
      dismiss = false;
      registry.port.requestDismiss("keyboard");
      dismiss = true;
      registry.port.requestDismiss("keyboard");
      assertEquals(origins, ["pointer", "keyboard"]);
    } finally {
      dispose();
    }
  });
});

Deno.test("menu ownership retains unavailable registered controls but excludes private and detached controls", () => {
  const nativeNode = Object.getOwnPropertyDescriptor(globalThis, "Node");
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: class Node {},
  });
  try {
    createRoot((dispose) => {
      try {
        const f = fixture();
        const a = f.item("Alpha"),
          b = f.item("Beta"),
          privateItem = f.item("Private");
        const registry = createMenuRegistry({
          root: () => f.root,
          visible: f.visible,
          dismiss() {},
        });
        registry.port.register(a);
        const removeB = registry.port.register(b);
        registry.port.notifyFocus(a.element);
        f.unavailable.add(a.element);
        assertEquals(registry.owns(a.element), true);
        assertEquals(registry.owns(privateItem.element), false);
        assertEquals(registry.owns(null), false);
        assertEquals(registry.itemFor(a.element), undefined);
        assertEquals(registry.items(), [b]);
        assertEquals(registry.itemFor(b.element), b);
        assertEquals(registry.port.tabIndex(() => b.element), 0);
        f.elements.splice(f.elements.indexOf(a.element), 1);
        assertEquals(registry.owns(a.element), false);
        removeB();
        assertEquals(registry.owns(b.element), false);
      } finally {
        dispose();
      }
    });
  } finally {
    if (nativeNode) Object.defineProperty(globalThis, "Node", nativeNode);
    else Reflect.deleteProperty(globalThis, "Node");
  }
});

Deno.test("useMenuItem outside a menu has zero registration or presentation side effects", () => {
  createRoot((dispose) => {
    try {
      assertEquals(
        useMenuItem({
          label() {
            throw new Error("An outside consumer must not be read");
          },
        }),
        undefined,
      );
    } finally {
      dispose();
    }
  });
});
