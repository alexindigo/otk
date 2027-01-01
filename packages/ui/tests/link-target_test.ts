// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { CommandHub } from "@otk/client";
import {
  bindContextTarget,
  contextTargets,
} from "../components/context-target.ts";
import { registerBrowserContextCommands } from "../features/context-menu.ts";
import {
  linkContext,
  linkContextAt,
  linkOwner,
  linksWithOwner,
  newTabDestination,
  newTabLinkHandler,
  type OpenLink,
} from "../features/link-target.ts";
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
    for (
      const invalid of [
        "javascript:alert(1)",
        "https:///foo",
        "http://\\foo",
        "http:foo",
        "/relative",
      ]
    ) {
      assertEquals(
        openTerminalLinkMenu(
          mount as unknown as HTMLElement,
          invalid,
          { clientX: 20, clientY: 30 },
        ),
        false,
        invalid,
      );
    }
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
    for (
      const invalid of [
        "javascript:alert(1)",
        "https:///foo",
        "http://\\foo",
        "http:foo",
        "/relative",
      ]
    ) {
      assertEquals(
        binding.activate(invalid, { clientX: 40, clientY: 50 }),
        false,
        invalid,
      );
      liveLookup = invalid;
      assertEquals(contextTargets([mount], { x: 10, y: 12 }), [], invalid);
    }
    liveLookup = undefined;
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

const url = "https://example.test/page";
const owner = { sidecarId: "local", sessionID: "s1", directory: undefined };

function click(
  path: unknown[],
  change: Partial<MouseEvent> = {},
): MouseEvent {
  return {
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    composedPath: () => path,
    ...change,
  } as MouseEvent;
}

Deno.test("only a plain click on a new-tab link has a new-tab destination", () => {
  const link = { tagName: "A", target: "_blank", href: url };
  const path = [{ tagName: "CODE" }, link, { tagName: "P" }, {}];
  assertEquals(newTabDestination(click(path)), url);
  for (
    const change of [
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
      { defaultPrevented: true },
    ]
  ) assertEquals(newTabDestination(click(path, change)), undefined);
  assertEquals(newTabDestination(click([{ ...link, target: "" }])), undefined);
  assertEquals(newTabDestination(click([{ ...link, href: "" }])), undefined);
  assertEquals(newTabDestination(click([{ tagName: "P" }])), undefined);
  for (
    const invalid of [
      "https:///foo",
      "http://\\foo",
      "http:foo",
      "javascript:alert(1)",
      "/relative",
    ]
  ) {
    assertEquals(
      newTabDestination(click([{ ...link, href: invalid }])),
      undefined,
      invalid,
    );
  }
});

Deno.test("a link takes the nearest session or project around it", () => {
  const link = linkContext(url);
  const session = { kind: "text-snippet", data: { ...owner, text: "x" } };
  const project = {
    kind: "project",
    data: { sidecarId: "local", directory: "/work" },
  };
  assertEquals(linkOwner([link, session, project]), owner);
  assertEquals(linkOwner([link, project]), {
    sidecarId: "local",
    sessionID: undefined,
    directory: "/work",
  });
  assertEquals(
    linkOwner([link, { kind: "terminal", data: undefined }]),
    undefined,
  );
  assertEquals(linksWithOwner([link]), [link]);
  assertEquals(linksWithOwner([link, session]), [
    { kind: "link", data: { text: url, owner } },
    session,
  ]);
});

Deno.test("a new-tab click is cancelled only when the desktop app takes it", () => {
  const previous = (globalThis as Record<string, unknown>).HTMLElement;
  class FakeElement extends EventTarget {}
  Object.assign(globalThis, { HTMLElement: FakeElement });
  try {
    const message = new FakeElement() as HTMLElement;
    const release = bindContextTarget(
      message,
      () => ({ kind: "reply", data: owner }),
    );
    const link = { tagName: "A", target: "_blank", href: url };
    const opened: unknown[] = [];
    let takes = true;
    const activate = newTabLinkHandler((...args) => {
      opened.push(args);
      return takes;
    });
    const dispatch = () => {
      const event = new Event("click", { cancelable: true });
      Object.defineProperties(event, {
        button: { value: 0 },
        composedPath: { value: () => [link, message] },
      });
      activate(event);
      return event.defaultPrevented;
    };
    assertEquals(dispatch(), true);
    takes = false;
    assertEquals(dispatch(), false);
    assertEquals(opened, [[url, owner], [url, owner]]);
    release();
  } finally {
    if (previous === undefined) {
      delete (globalThis as Record<string, unknown>).HTMLElement;
    } else (globalThis as Record<string, unknown>).HTMLElement = previous;
  }
});

Deno.test("Open link in new tab asks the desktop app first, then the browser", async () => {
  const previous = globalThis.open;
  const browser: unknown[] = [];
  globalThis.open = ((...args: unknown[]) => {
    browser.push(args);
    return null;
  }) as typeof globalThis.open;
  async function run(openLink?: OpenLink) {
    const commands = new CommandHub(() => ({}));
    const release = registerBrowserContextCommands(commands, openLink);
    await commands.run("context.link.open", { text: url, owner });
    release();
    return browser.splice(0);
  }
  try {
    const native = [[url, "_blank", "noopener,noreferrer"]];
    const app: unknown[] = [];
    assertEquals(await run(), native);
    assertEquals(await run(() => false), native);
    assertEquals(await run((...args) => app.push(args) > 0), []);
    assertEquals(app, [[url, owner]]);
    for (
      const invalid of [
        "https:///foo",
        "http://\\foo",
        "http:foo",
        "javascript:alert(1)",
        "/relative",
      ]
    ) {
      const commands = new CommandHub(() => ({}));
      const rejectedApp: unknown[] = [];
      const release = registerBrowserContextCommands(
        commands,
        (...args) => rejectedApp.push(args) > 0,
      );
      assertEquals(
        commands.enabled("context.link.open", undefined, {
          text: invalid,
          owner,
        }),
        false,
        invalid,
      );
      await assertRejects(
        () => commands.run("context.link.open", { text: invalid, owner }),
        Error,
        "Command unavailable",
      );
      release();
      assertEquals(rejectedApp, [], invalid);
      assertEquals(browser.splice(0), [], invalid);
    }
  } finally {
    globalThis.open = previous;
  }
});
