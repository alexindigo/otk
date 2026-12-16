// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { contextTargets } from "../components/context-target.ts";
import { linkContext, linkContextAt } from "../features/link-target.ts";
import {
  bindTerminalLinkTarget,
  openTerminalLinkMenu,
} from "../terminal/adapter.ts";

Deno.test("point-based and DOM links use one context and preserve the target URL", () => {
  const url = "https://example.test/auth?next=%2Fsettings&flow=fixture";
  function lookup(x: number, y: number) {
    return x === 10 && y === 5 ? url : undefined;
  }
  const target = { kind: "link", data: { text: url } };
  assertEquals(linkContext(url), target);
  assertEquals(linkContextAt(lookup, { x: 10, y: 5 }), target);
  assertEquals(linkContextAt(lookup, { x: 10, y: 6 }), undefined);
  assertEquals(linkContextAt(lookup), undefined);
});

Deno.test("terminal link activation dispatches the link context menu instead of opening directly", () => {
  const previousMouse = (globalThis as Record<string, unknown>).MouseEvent;
  const previousElement = (globalThis as Record<string, unknown>).HTMLElement;
  class FakeMouseEvent extends Event {
    readonly button: number;
    readonly clientX: number;
    readonly clientY: number;
    constructor(type: string, init: MouseEventInit = {}) {
      super(type, init);
      this.button = init.button ?? 0;
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
    }
  }
  class FakeElement extends EventTarget {}
  Object.assign(globalThis, {
    MouseEvent: FakeMouseEvent,
    HTMLElement: FakeElement,
  });
  try {
    const dispatched: FakeMouseEvent[] = [];
    const mount = new FakeElement();
    mount.addEventListener("contextmenu", (event) => {
      dispatched.push(event as FakeMouseEvent);
    });
    const url = "https://auth.example.test/authorize?client_id=otk";
    assertEquals(
      openTerminalLinkMenu(
        mount as unknown as HTMLElement,
        "javascript:alert(1)",
        { clientX: 20, clientY: 30 },
      ),
      false,
    );
    assertEquals(dispatched.length, 0);
    assertEquals(
      openTerminalLinkMenu(mount as unknown as HTMLElement, url, {
        clientX: 20,
        clientY: 30,
      }),
      true,
    );
    assertEquals(dispatched.length, 1);
    assertEquals(dispatched[0].type, "contextmenu");
    assertEquals(dispatched[0].clientX, 20);
    assertEquals(dispatched[0].clientY, 30);

    let liveLookup: string | undefined = undefined;
    const binding = bindTerminalLinkTarget(
      mount as unknown as HTMLElement,
      () => liveLookup,
    );
    assertEquals(binding.activate(url, { clientX: 40, clientY: 50 }), true);
    assertEquals(dispatched.length, 2);
    // Preserves the activated link even if terminal output scrolled before menu lookup.
    assertEquals(
      contextTargets([mount], { x: 40, y: 50 }),
      [linkContext(url)],
    );
    // After consumption, right-click falls back to live coordinate lookup.
    assertEquals(contextTargets([mount], { x: 40, y: 50 }), []);
    liveLookup = "https://example.test/live";
    assertEquals(
      contextTargets([mount], { x: 10, y: 12 }),
      [linkContext(liveLookup)],
    );
    binding.release();
    assertEquals(contextTargets([mount], { x: 10, y: 12 }), []);
  } finally {
    if (previousMouse === undefined) {
      delete (globalThis as Record<string, unknown>).MouseEvent;
    } else {
      (globalThis as Record<string, unknown>).MouseEvent = previousMouse;
    }
    if (previousElement === undefined) {
      delete (globalThis as Record<string, unknown>).HTMLElement;
    } else {
      (globalThis as Record<string, unknown>).HTMLElement = previousElement;
    }
  }
});
