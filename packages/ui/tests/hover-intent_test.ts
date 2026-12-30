// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { hoverIntent } from "../components/hover-intent.ts";

class HoverTarget extends EventTarget {
  isConnected = true;
  hovered = true;
  listeners = new Map<string, Set<EventListenerOrEventListenerObject | null>>();
  get bindings() {
    return [...this.listeners.values()].reduce(
      (count, listeners) => count + listeners.size,
      0,
    );
  }
  get element(): HTMLElement {
    return this as unknown as HTMLElement;
  }
  override addEventListener(
    ...args: Parameters<EventTarget["addEventListener"]>
  ) {
    const [type, listener] = args;
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    super.addEventListener(...args);
  }
  override removeEventListener(
    ...args: Parameters<EventTarget["removeEventListener"]>
  ) {
    const [type, listener] = args;
    this.listeners.get(type)?.delete(listener);
    super.removeEventListener(...args);
  }
  matches(selector: string) {
    return selector === ":hover" && this.hovered;
  }
  contains(target: Node | null) {
    return target === this.element;
  }
}

/** Controlled clock and minimal native ports: no browser and no real waiting. */
function hoverWorld(open = "500ms", close = "150ms") {
  let now = 0, serial = 0;
  const timers = new Map<number, { callback: () => void; at: number }>();
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const reads: string[] = [];
  function install(name: string, value: unknown) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  install("getComputedStyle", () => ({
    getPropertyValue(token: string) {
      reads.push(token);
      return token === "--hover-open-delay" ? open : close;
    },
  }));
  install("setTimeout", (callback: () => void, ms: number) => {
    const id = ++serial;
    timers.set(id, { callback, at: now + ms });
    return id;
  });
  install("clearTimeout", (id: number) => {
    timers.delete(id);
  });
  install("performance", { now: () => now });
  install("Node", HoverTarget);
  install("document", { activeElement: null });
  function advance(ms: number) {
    now += ms;
    while (true) {
      const next = [...timers].find(([, timer]) => timer.at <= now);
      if (!next) return;
      timers.delete(next[0]);
      next[1].callback();
    }
  }
  function restore() {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
  return { timers, reads, advance, restore };
}

Deno.test("delegated hover owns the theme dwell and retarget cancellation without binding targets", () => {
  const world = hoverWorld();
  try {
    const root = new HoverTarget(),
      a = new HoverTarget(),
      b = new HoverTarget();
    const opened: string[] = [];
    let closes = 0;
    const intent = hoverIntent(root.element, {
      delegated: true,
      closeOn: "anchor-leave",
      open: (reason) => opened.push(reason),
      close: () => closes++,
    });
    assertEquals(world.reads, ["--hover-open-delay", "--hover-close-delay"]);
    assertEquals(root.bindings, 0);
    intent.retarget(a.element);
    intent.rest();
    world.advance(499);
    assertEquals(opened, []);
    intent.retarget(b.element);
    assertEquals(world.timers.size, 0);
    intent.rest();
    world.advance(500);
    assertEquals(opened, ["pointer"]);
    assertEquals(intent.leaveAnchor("pointerleave", true), false);
    assertEquals(intent.leaveAnchor("pointerleave", false), true);
    assertEquals(closes, 1);
    intent.rest();
    intent.cancel();
    world.advance(500);
    assertEquals(opened, ["pointer"]);
    intent.rest();
    intent.dispose();
    world.advance(500);
    assertEquals(opened, ["pointer"]);
    assertEquals(a.bindings + b.bindings + root.bindings, 0);
  } finally {
    world.restore();
  }
});

Deno.test("delegated hover preserves second-based theme units and rejects detached or unhovered anchors", () => {
  const world = hoverWorld("0.5s", "0.15s");
  try {
    const target = new HoverTarget();
    let opens = 0, closes = 0;
    const intent = hoverIntent(target.element, {
      delegated: true,
      closeOn: "anchor-leave",
      open: () => opens++,
      close: () => closes++,
    });
    intent.rest();
    target.isConnected = false;
    world.advance(500);
    assertEquals(opens, 0);
    target.isConnected = true;
    target.hovered = false;
    intent.rest();
    world.advance(500);
    assertEquals(opens, 0);
    target.hovered = true;
    intent.rest();
    world.advance(500);
    assertEquals(opens, 1);
    assertEquals(intent.leaveAnchor("focusout", false), true);
    assertEquals(closes, 1);
    intent.dispose();
  } finally {
    world.restore();
  }
});

Deno.test("ordinary hover keeps native region listeners, rest, focus and anchor-leave policy", () => {
  const world = hoverWorld();
  try {
    const target = new HoverTarget();
    const opened: string[] = [];
    let closes = 0;
    const intent = hoverIntent(target.element, {
      closeOn: "anchor-leave",
      open: (reason) => opened.push(reason),
      close: () => closes++,
    });
    assertEquals(target.bindings, 5);
    target.dispatchEvent(new Event("mouseenter"));
    world.advance(250);
    target.dispatchEvent(new Event("mousemove"));
    world.advance(250);
    assertEquals(opened, []);
    world.advance(250);
    assertEquals(opened, ["pointer"]);
    target.dispatchEvent(new Event("focusin"));
    assertEquals(opened, ["pointer", "keyboard"]);
    target.dispatchEvent(new Event("mouseleave"));
    assertEquals(closes, 1);
    const panel = new HoverTarget();
    const release = intent.retain(panel.element);
    assertEquals(panel.bindings, 4);
    release();
    assertEquals(panel.bindings, 0);
    intent.dispose();
    assertEquals(target.bindings, 0);
  } finally {
    world.restore();
  }
});
