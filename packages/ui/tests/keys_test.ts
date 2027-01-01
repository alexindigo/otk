// SPDX-License-Identifier: LGPL-3.0-only
// Equivalent kosmozoo t_keys.mjs coverage, plus the OTK dispatcher contract.
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  bindingMatches,
  comboFromEvent,
  type KeyBinding,
  makeKeymap,
  menuKeyAllowed,
  optionHeld,
  optionInvocationContext,
} from "../keyboard/keys.ts";
import { createKeyboard } from "../keyboard/dispatcher.ts";
import { commandHints } from "../keyboard/command-hints.ts";
import { bindNewSessionShortcut } from "../shell/commands/sessions.ts";
import { CommandHub } from "@otk/client";
import { createRoot } from "solid-js";
const ev = (
  key: string,
  mods: { shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean } = {},
) => ({
  key,
  shiftKey: !!mods.shift,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  metaKey: !!mods.meta,
});
const make = () => makeKeymap({ describe: (id) => id, request: () => true });
Deno.test("New Session dispatches its configured chord from the composer", () => {
  const commands: string[] = [];
  const km = makeKeymap({
    describe: (id) => id,
    request(binding) {
      commands.push(binding.command);
      return true;
    },
  });
  bindNewSessionShortcut(km);
  assertEquals(km.keys("session.new"), [""]);
  km.setKeymap({ "session.new": "Ctrl+Alt+N" });
  const target = Object.assign(new EventTarget(), {
    closest: (selector: string) =>
      selector.includes("[role=textbox]") ? {} : null,
  });
  let prevented = false;
  assert(km.dispatch({
    ...ev("n", { ctrl: true, alt: true }),
    target,
    getModifierState: () => false,
    preventDefault: () => prevented = true,
  }));
  assert(prevented);
  assertEquals(commands, ["session.new"]);
});

Deno.test("a composer shortcut does not consume AltGr text input", () => {
  const km = makeKeymap({
    describe: (id) => id,
    request: () => {
      throw new Error("AltGr must not call a command");
    },
  });
  km.bind({
    id: "opted-in",
    command: "example",
    key: "Ctrl+Alt+N",
    inPrompt: true,
  });
  const target = Object.assign(new EventTarget(), {
    closest: (selector: string) =>
      selector.includes("[role=textbox]") ? {} : null,
  });
  assert(
    !km.dispatch({
      ...ev("n", { ctrl: true, alt: true }),
      target,
      getModifierState: (modifier: string) => modifier === "AltGraph",
      preventDefault: () => {
        throw new Error("AltGr must not be prevented");
      },
    }),
  );
});

Deno.test("keys port: bare letters ignore Shift and require no Ctrl/Alt/Meta", () => {
  assert(bindingMatches("h", ev("h")));
  assert(bindingMatches("h", ev("H", { shift: true })));
  assert(!bindingMatches("h", ev("h", { ctrl: true })));
  assert(!bindingMatches("h", ev("x")));
});
Deno.test("keys port: shifted glyph question mark matches", () => {
  assert(bindingMatches("?", ev("?", { shift: true })));
});
Deno.test("keys port: exact combo modifier matching", () => {
  assert(bindingMatches("Shift+ArrowRight", ev("ArrowRight", { shift: true })));
  assert(!bindingMatches("Shift+ArrowRight", ev("ArrowRight")));
  assert(!bindingMatches("ArrowRight", ev("ArrowRight", { shift: true })));
  assert(bindingMatches("Alt+ArrowLeft", ev("ArrowLeft", { alt: true })));
  assert(
    bindingMatches(
      "Alt+Shift+ArrowLeft",
      ev("ArrowLeft", { alt: true, shift: true }),
    ),
  );
  assert(
    !bindingMatches("Alt+Shift+ArrowLeft", ev("ArrowLeft", { alt: true })),
  );
});
Deno.test("keys port: overrides, same-context conflict, dispatch and reset", () => {
  let fired = 0;
  const km = makeKeymap({
    describe: (id) => id,
    request: () => {
      fired++;
      return true;
    },
  });
  km.bind({ id: "a", command: "test.a", key: "a", ctx: "t" });
  km.bind({ id: "b", command: "test.b", key: "b", ctx: "t" });
  km.setKeymap({ a: "Shift+F1" });
  assertEquals(km.list()[0].key, "Shift+F1");
  assert(km.list()[0].overridden);
  assertEquals(km.rebind("b", "Shift+F1"), { conflict: "a" });
  km.bind({ id: "other", command: "test.other", key: "x", ctx: "other" });
  assertEquals(km.rebind("other", "Shift+F1"), { ok: true });
  assertEquals(km.rebind("a", "F2"), { ok: true });
  assertEquals(fired, 0);
  assert(km.dispatch(ev("F2")));
  assertEquals(fired, 1);
  km.resetAll();
  assertEquals(km.list()[0].key, "a");
  assert(!km.list()[0].overridden);
});
Deno.test("keys port: canonical modifier order", () => {
  assertEquals(
    comboFromEvent(ev("F5", { ctrl: true, alt: true, shift: true })),
    "Ctrl+Alt+Shift+F5",
  );
  assertEquals(comboFromEvent(ev("c")), "c");
});
Deno.test("keys port: bare letter conflicts are case-insensitive", () => {
  const km = make();
  km.bind({ id: "a", command: "a", key: "h", ctx: "c" });
  km.bind({ id: "b", command: "b", key: "j", ctx: "c" });
  assertEquals(km.findConflict("b", "H"), "a");
  assertEquals(km.findConflict("b", "F9"), null);
});
Deno.test("keys port: accessors, symbols, hidden callbacks, cycles and sparse arrays reject without activation", () => {
  let reads = 0, described = 0;
  const km = makeKeymap({
    request: () => false,
    describe: () => {
      described++;
      return "mode";
    },
  });
  const base = { id: "test", key: "x", command: "workbench.mode" },
    cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (
    const binding of [
      {
        ...base,
        get args() {
          reads++;
          return { mode: "split" };
        },
      },
      {
        ...base,
        args: {
          get mode() {
            reads++;
            return "split";
          },
        },
      },
      { ...base, [Symbol("callback")]() {} },
      Object.defineProperty({ ...base }, "callback", {
        value() {},
        enumerable: false,
      }),
      { ...base, args: cycle },
      { ...base, args: { ids: Array(1) } },
    ]
  ) {
    assertThrows(() => km.bind(binding as KeyBinding), TypeError);
  }
  assertEquals(reads, 0);
  assertEquals(described, 0);
  assertEquals(km.list(), []);
});
Deno.test("keys port: invalid metadata cannot become a row", () => {
  const km = makeKeymap({
    request: () => false,
    describe: () => (() => "executor") as unknown as string,
  });
  assertThrows(
    () => km.bind({ id: "bad", command: "known", key: "x" }),
    TypeError,
  );
  assertEquals(km.list(), []);
  const valid = make();
  for (
    const descriptor of [{ id: 1, key: "x", command: "known" }, {
      id: "bad",
      key: "x",
      command: "known",
      desc: [],
    }, { id: "bad", key: "x", command: "known", args: [] }]
  ) {
    assertThrows(
      () => valid.bind(descriptor as unknown as KeyBinding),
      TypeError,
    );
  }
  valid.bind({
    id: "valid",
    key: "x",
    command: "known",
    args: { mode: "split" },
  });
  assertEquals(valid.list()[0].desc, "known");
  assert(valid.dispatch(ev("x")));
});
Deno.test("keys: Mod alias and global overlap conflicts match the actual dispatch domain", () => {
  assert(bindingMatches("Mod+k", ev("K", { ctrl: true })));
  assert(bindingMatches("Mod+k", ev("k", { meta: true }), true));
  assert(!bindingMatches("Mod+k", ev("k", { ctrl: true }), true));
  const km = make();
  km.bind({ id: "a", key: "Mod+k", command: "a" });
  km.bind({ id: "b", key: "Tab", command: "b", ctx: "prompt" });
  assertEquals(km.findConflict("b", "Ctrl+k"), "a");
  assertEquals(km.rebind("missing", "x").error, "Unknown binding: missing");
});
Deno.test("command hint keys and tooltips share the current platform shortcut", () => {
  for (const mac of [false, true]) {
    createRoot((dispose) => {
      try {
        const commands = new CommandHub(() => ({}), () => ["Ctrl+f"]);
        const id = "probe.search", description = "Search open commands.";
        commands.register({
          id,
          title: "Search",
          description,
          category: "Commands",
          run: () => {},
        });
        const fallback = commandHints({ commands });
        assertEquals(fallback.keys(id), "Ctrl+F");
        assertEquals(fallback.tooltip(id), `${description} (Ctrl+F)`);
        const keyboard = createKeyboard(commands, () => {}, mac);
        const { keymap } = keyboard;
        keymap.bind({ id, command: id, key: "Mod+k" });
        const hints = commandHints({ commands, keyboard });
        const check = (key: string) => {
          assertEquals(hints.keys(id), key);
          assertEquals(
            hints.tooltip(id),
            key ? `${description} (${key})` : description,
          );
        };
        check(mac ? "⌘K" : "Ctrl+K");
        for (
          const [raw, display] of [
            ["Ctrl+j", "Ctrl+J"],
            ["Mod+'", mac ? "⌘'" : "Ctrl+'"],
            ["Mod++", mac ? "⌘+" : "Ctrl++"],
            ["+", "+"],
            ["Escape", "Esc"],
            ["", ""],
          ]
        ) {
          assertEquals(keymap.rebind(id, raw), { ok: true });
          check(display);
          assertEquals(keymap.overrides(), { [id]: raw });
        }
      } finally {
        dispose();
      }
    });
  }
});
Deno.test("keys: opt-in typing, predicate, unregister, composition and repeat lifetimes", () => {
  let calls = 0, enabled = true;
  const km = makeKeymap({
    describe: (id) => id,
    request: () => {
      calls++;
      return true;
    },
  });
  const release = km.bind({ id: "a", command: "a", key: "Tab" }, () => enabled);
  const target = {
    closest: (selector: string) => selector.includes("input,") ? {} : null,
  } as unknown as EventTarget;
  assert(!km.dispatch({ ...ev("Tab"), target }));
  assert(km.dispatch(ev("Tab")));
  enabled = false;
  assert(!km.dispatch(ev("Tab")));
  release();
  release();
  assertEquals(km.list(), []);
  km.bind({ id: "b", command: "b", key: "Tab", inPrompt: true });
  assert(km.dispatch({ ...ev("Tab"), target }));
  assert(!km.dispatch({ ...ev("Tab"), isComposing: true }));
  assert(!km.dispatch({ ...ev("Tab"), repeat: true }));
  assertEquals(calls, 2);
});
Deno.test("keymap leaves typed Space to text even for an in-prompt override", () => {
  const km = make();
  km.bind({ id: "insert", command: "insert", key: "Enter", inPrompt: true });
  km.bind({ id: "palette", command: "palette", key: "Ctrl+k", inPrompt: true });
  const target = {
    closest: (selector: string) =>
      selector.includes("[role=textbox]") ? {} : null,
  } as unknown as EventTarget;
  km.setKeymap({ insert: " ", palette: "Ctrl+ " });
  assert(!km.dispatch({ ...ev(" "), target }));
  assert(!km.dispatch({ ...ev(" "), target, shiftKey: true }));
  assert(km.dispatch({ ...ev(" "), target, ctrlKey: true }));
  assert(km.dispatch(ev(" ")));
});
Deno.test("keymap publishes indexed shortcuts only on binding changes", () => {
  const km = make();
  const id = "action";
  const first = km.bind({ id: "first", command: id, key: "Mod+a" });
  const second = km.bind({ id: "second", command: id, key: "Mod+a" });
  km.bind({ id: "third", command: id, key: "Alt+a" });
  assertEquals(km.shortcut(id), "Ctrl+A or Alt+A");
  km.setKeymap({ first: "", second: "Ctrl+k" });
  assertEquals(km.keys(id), ["", "Ctrl+k", "Alt+a"]);
  const keys = km.keys(id);
  let publications = 0;
  const stop = km.subscribe(() => publications++);
  km.setKeymap({ second: "Ctrl+k", first: "" });
  assert(km.keys(id) === keys);
  assertEquals(publications, 0);
  assertEquals(km.shortcut(id), "Ctrl+K or Alt+A");
  first();
  second();
  assertEquals(km.shortcut(id), "Alt+A");
  stop();
});
Deno.test("keys: ordered layer closure invokes registered IDs and disposes independently", async () => {
  const hub = new CommandHub(), calls: string[] = [];
  for (const id of ["editor", "dock", "dialog"]) {
    hub.register({
      id,
      title: id,
      category: "Layers",
      run: () => {
        calls.push(id);
      },
    });
  }
  const keyboard = createKeyboard(hub, (error) => {
    throw error;
  });
  const editor = keyboard.layer("editor", () => true, 10),
    dock = keyboard.layer("dock", () => true, 20),
    dialog = keyboard.layer("dialog", () => true, 30);
  let prevented = 0;
  const event = { ...ev("Escape"), preventDefault: () => prevented++ };
  assert(keyboard.close(event));
  await Promise.resolve();
  dialog();
  assert(keyboard.close(event));
  dock();
  assert(keyboard.close(event));
  editor();
  assert(!keyboard.close(event));
  assertEquals(calls, ["dialog", "dock", "editor"]);
  assertEquals(prevented, 3);
});
Deno.test("keys: reset does not silently introduce a conflict", () => {
  const km = make();
  km.bind({ id: "a", command: "a", key: "a" });
  km.bind({ id: "b", command: "b", key: "b" });
  km.rebind("a", "x");
  km.rebind("b", "a");
  assertEquals(km.resetKey("a"), { conflict: "b" });
  assertEquals(km.list()[0].key, "x");
});
Deno.test("unavailable commands retain owner titles in key rows and registry discovery", () => {
  const hub = new CommandHub();
  let calls = 0;
  hub.register({
    id: "external.hidden",
    title: "Insert newline",
    category: "Prompt",
    enabled: () => false,
    run: () => {
      calls++;
    },
  });
  const keyboard = createKeyboard(hub, (error) => {
    throw error;
  });
  keyboard.keymap.bind({
    id: "external.hidden",
    command: "external.hidden",
    key: "Enter",
    inPrompt: true,
  });
  assertEquals(hub.list().map((row) => row.cmd.id), ["external.hidden"]);
  assertEquals(keyboard.keymap.list()[0].desc, "Insert newline");
  assertEquals(calls, 0);
  assertEquals(keyboard.keymap.dispatch(ev("Enter")), false);
  assertEquals(calls, 0);
});
Deno.test("keyboard availability and invocation both receive the binding's data arguments", async () => {
  const hub = new CommandHub();
  let observed = "";
  hub.register({
    id: "external.args",
    arguments: { type: "object", properties: { value: { type: "string" } } },
    title: "Arguments",
    category: "External",
    enabled: (_ctx, args?: { value: string }) => args?.value === "bound",
    run: (_ctx, args: { value: string }) => {
      observed = args.value;
    },
  });
  const keyboard = createKeyboard(hub, (error) => {
    throw error;
  });
  const release = keyboard.keymap.bind({
    id: "external.args",
    command: "external.args",
    key: "x",
    args: { value: "bound" },
  });
  assert(keyboard.keymap.dispatch(ev("x")));
  await Promise.resolve();
  assertEquals(observed, "bound");
  release();
});
Deno.test("menu Option activates only opted-in actions and not AltGraph text", () => {
  const option = { key: "Enter", altKey: true };
  assertEquals(optionHeld(option), true);
  assertEquals(menuKeyAllowed(option, true), true);
  assertEquals(menuKeyAllowed({ ...option, key: " " }, true), true);
  assertEquals(menuKeyAllowed(option), false);
  assertEquals(menuKeyAllowed({ ...option, key: "a" }, true), false);
  assertEquals(menuKeyAllowed({ ...option, ctrlKey: true }, true), false);
  assertEquals(menuKeyAllowed({ key: "Enter" }), true);
  const altGraph = {
    ...option,
    getModifierState: (key: string) => key === "AltGraph",
  };
  assertEquals(optionHeld(altGraph), false);
  assertEquals(menuKeyAllowed(altGraph, true), false);
});
Deno.test("optionInvocationContext attaches optionHeld only for opted-in actions", () => {
  const base = { sessionID: "s1" };
  assertEquals(
    optionInvocationContext(base, false, { altKey: true }),
    undefined,
  );
  assertEquals(
    optionInvocationContext(base, undefined, { altKey: true }),
    undefined,
  );
  assertEquals(optionInvocationContext(base, true), undefined);
  assertEquals(
    optionInvocationContext(base, true, { altKey: false }),
    { ...base, optionHeld: false },
  );
  assertEquals(
    optionInvocationContext(base, true, { altKey: true }),
    { ...base, optionHeld: true },
  );
  assertEquals(
    optionInvocationContext(base, true, {
      altKey: true,
      getModifierState: (key: string) => key === "AltGraph",
    }),
    { ...base, optionHeld: false },
  );
});
