// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  canTransferComposerFocus,
  createFocusOwner,
} from "../keyboard/focus.ts";

function withDomStubs(
  run: (
    types: {
      makeElement: (name: string) => HTMLElement;
      makeTextArea: (name: string) => HTMLTextAreaElement;
      makeInput: (name: string) => HTMLInputElement;
    },
  ) => Promise<void>,
): Promise<void> {
  const prevElement = globalThis.HTMLElement;
  const prevTextArea = globalThis.HTMLTextAreaElement;
  const prevInput = globalThis.HTMLInputElement;
  class StubElement {
    isConnected = true;
    isContentEditable = false;
    ownerDocument!: Document;
    constructor(public readonly name: string) {}
    closest() {
      return null;
    }
    checkVisibility() {
      return true;
    }
    matches() {
      return false;
    }
    focus() {
      (this.ownerDocument as unknown as { activeElement: unknown })
        .activeElement = this;
    }
  }
  class StubTextArea extends StubElement {}
  class StubInput extends StubElement {
    type = "search";
  }
  Object.assign(globalThis, {
    HTMLElement: StubElement,
    HTMLTextAreaElement: StubTextArea,
    HTMLInputElement: StubInput,
  });
  return run({
    makeElement: (name) => new StubElement(name) as unknown as HTMLElement,
    makeTextArea: (name) =>
      new StubTextArea(name) as unknown as HTMLTextAreaElement,
    makeInput: (name) => new StubInput(name) as unknown as HTMLInputElement,
  }).finally(() => {
    Object.assign(globalThis, {
      HTMLElement: prevElement,
      HTMLTextAreaElement: prevTextArea,
      HTMLInputElement: prevInput,
    });
  });
}

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve());
}

Deno.test("explicit terminal-add handoff leaves nativeTextField intent.from and retries when popover closes", () =>
  withDomStubs(async ({ makeElement, makeTextArea }) => {
    let popoverOpen = true;
    const composer = makeElement("composer");
    Object.assign(composer, { isContentEditable: true });
    const terminal = makeTextArea("ghostty-textarea");
    const doc = {
      activeElement: terminal as Element | null,
      body: makeElement("body"),
      documentElement: makeElement("html"),
      visibilityState: "visible",
      hasFocus: () => true,
      querySelector: (selector: string) =>
        popoverOpen && selector.includes(":popover-open")
          ? ({} as Element)
          : null,
      getSelection: () => ({ isCollapsed: true }),
      addEventListener: () => {},
      removeEventListener: () => {},
      defaultView: null,
    } as unknown as Document;
    Object.assign(composer, { ownerDocument: doc });
    Object.assign(terminal, { ownerDocument: doc });

    let toEndCalls = 0;
    const owner = createFocusOwner();
    const stop = owner.start(doc);
    const binding = owner.bindComposerFocus(
      () => ({
        element: composer,
        toEnd: () => {
          toEndCalls++;
        },
      }),
      () => {},
    );
    try {
      binding.request("terminal-add");
      await flushMicrotasks();
      // Still blocked while context menu popover is open.
      assertEquals(doc.activeElement, terminal);

      popoverOpen = false;
      owner.surfaceClosed(undefined);
      await flushMicrotasks();
      assertEquals(doc.activeElement, composer);
      assertEquals(toEndCalls, 1);
    } finally {
      binding.release();
      stop();
    }
  }));

Deno.test("explicit terminal-add handoff still vetoes if focus moved to another nativeTextField", () =>
  withDomStubs(async ({ makeElement, makeTextArea, makeInput }) => {
    let popoverOpen = true;
    const composer = makeElement("composer");
    Object.assign(composer, { isContentEditable: true });
    const terminal = makeTextArea("ghostty-textarea");
    const search = makeInput("search-input");
    const doc = {
      activeElement: terminal as Element | null,
      body: makeElement("body"),
      documentElement: makeElement("html"),
      visibilityState: "visible",
      hasFocus: () => true,
      querySelector: (selector: string) =>
        popoverOpen && selector.includes(":popover-open")
          ? ({} as Element)
          : null,
      getSelection: () => ({ isCollapsed: true }),
      addEventListener: () => {},
      removeEventListener: () => {},
      defaultView: null,
    } as unknown as Document;
    Object.assign(composer, { ownerDocument: doc });
    Object.assign(terminal, { ownerDocument: doc });
    Object.assign(search, { ownerDocument: doc });

    const owner = createFocusOwner();
    const stop = owner.start(doc);
    const binding = owner.bindComposerFocus(
      () => ({ element: composer, toEnd: () => {} }),
      () => {},
    );
    try {
      binding.request("terminal-add");
      await flushMicrotasks();
      (doc as unknown as { activeElement: Element | null }).activeElement =
        search;
      popoverOpen = false;
      owner.surfaceClosed(undefined);
      await flushMicrotasks();
      assertEquals(doc.activeElement, search);
    } finally {
      binding.release();
      stop();
    }
  }));

Deno.test("non-explicit composer focus event still vetoes leaving a nativeTextField", () =>
  withDomStubs(async ({ makeElement, makeTextArea }) => {
    const composer = makeElement("composer");
    Object.assign(composer, { isContentEditable: true });
    const terminal = makeTextArea("ghostty-textarea");
    const doc = {
      activeElement: terminal as Element | null,
      body: makeElement("body"),
      documentElement: makeElement("html"),
      visibilityState: "visible",
      hasFocus: () => true,
      querySelector: () => null,
      getSelection: () => ({ isCollapsed: true }),
      addEventListener: () => {},
      removeEventListener: () => {},
      defaultView: null,
    } as unknown as Document;
    Object.assign(composer, { ownerDocument: doc });
    Object.assign(terminal, { ownerDocument: doc });

    const owner = createFocusOwner();
    const stop = owner.start(doc);
    const binding = owner.bindComposerFocus(
      () => ({ element: composer, toEnd: () => {} }),
      () => {},
    );
    try {
      binding.request("visible");
      await flushMicrotasks();
      assertEquals(doc.activeElement, terminal);
    } finally {
      binding.release();
      stop();
    }
  }));

Deno.test("canTransferComposerFocus allows explicit handoff only from intent.from", () =>
  withDomStubs(({ makeElement, makeTextArea, makeInput }) => {
    const composer = makeElement("composer");
    Object.assign(composer, { isContentEditable: true });
    const terminal = makeTextArea("ghostty-textarea");
    const search = makeInput("search-input");
    assertEquals(
      canTransferComposerFocus(
        "terminal-add",
        terminal,
        terminal,
        composer,
        false,
      ),
      true,
    );
    assertEquals(
      canTransferComposerFocus("explicit", terminal, terminal, composer, false),
      true,
    );
    assertEquals(
      canTransferComposerFocus(
        "terminal-add",
        search,
        terminal,
        composer,
        false,
      ),
      false,
    );
    assertEquals(
      canTransferComposerFocus("visible", terminal, terminal, composer, false),
      false,
    );
    assertEquals(
      canTransferComposerFocus("terminal-add", null, terminal, composer, true),
      true,
    );
    return Promise.resolve();
  }));
