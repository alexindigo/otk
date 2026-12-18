// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import {
  createTerminalPanel,
  terminalTabs,
} from "../features/terminal/model.ts";
import { createKeyboard } from "../keyboard/dispatcher.ts";
import {
  CommandHub,
  FeedbackFailure,
  type OperationReport,
  RequestFailure,
  TerminalBox,
  terminalRunFailureOwned,
} from "@otk/client";
import { emptyDraft, serialize } from "../components/prompt/model.ts";
import { applyPastedText } from "../components/prompt/paste.ts";
import type { TerminalInfo } from "@otk/protocol";
import type { SidecarConnection } from "@otk/client";
import type { ThemeEngine } from "../theme/engine.ts";
import { terminalSocketFor } from "../terminal/connections.ts";

for (const mode of ["docked", "expanded"] as const) {
  Deno.test(`closing every shell leaves the terminal box ${mode}`, async () => {
    const terminal = (id: string): TerminalInfo => ({
      id,
      title: id,
      foreground: null,
      cols: 80,
      rows: 24,
      status: "running",
      exitCode: null,
      startedAt: 0,
    });
    let list = [terminal("1"), terminal("2")];
    const connection = {
      base: new URL("http://fixture/api/"),
      options: {},
      rpc: {
        call(method: string, args: { terminalID: string }) {
          if (method === "terminal.list") return Promise.resolve(list);
          if (method === "terminal.close") {
            list = list.filter(({ id }) => id !== args.terminalID);
            return Promise.resolve(undefined);
          }
          throw new Error(`Unexpected terminal request: ${method}`);
        },
      },
    } as unknown as SidecarConnection;
    const theme = { subscribe: () => () => {} } as unknown as ThemeEngine;
    const box = new TerminalBox();
    box.toggle();
    if (mode === "expanded") box.expand();
    const panel = createTerminalPanel(
      connection,
      "tstv1-a",
      theme,
      () => {},
      undefined,
      box,
    );
    try {
      await panel.start();
      await panel.closeIndex(0);
      assertEquals(panel.terminals.state.list.map(({ id }) => id), ["2"]);
      await panel.closeIndex(0);
      assertEquals(box.mode, mode);
      assertEquals(panel.terminals.state.list, []);
      assertEquals(panel.state.creating, false);
    } finally {
      panel.dispose();
    }
  });
}

Deno.test("terminal close control settles at close, but a rejected mutation stays retryable", async () => {
  const initial: TerminalInfo = {
    id: "1",
    title: "shell",
    foreground: null,
    cols: 80,
    rows: 24,
    startedAt: 1,
    status: "running",
    exitCode: null,
  };
  const replacement = { ...initial, startedAt: 2 };
  const listReply = Promise.withResolvers<typeof initial[]>();
  const refreshStarted = Promise.withResolvers<void>();
  const failure = new RequestFailure({
    code: "terminal.close-rejected",
    diagnosticID: "close-fixture",
    retry: "new-intent",
  });
  const readFailure = new RequestFailure({
    code: "terminal-unavailable",
    diagnosticID: "list-fixture",
    retry: "new-intent",
  });
  let checks = 0, attempts = 0;
  const connection = {
    base: new URL("http://fixture/api/"),
    options: {},
    rpc: {
      call(method: string) {
        if (method === "terminal.close") {
          return ++attempts <= 2
            ? Promise.reject(failure)
            : Promise.resolve(null);
        }
        assertEquals(method, "terminal.list");
        switch (++checks) {
          case 1:
            return Promise.resolve([initial]);
          case 2:
            refreshStarted.resolve();
            return listReply.promise;
          case 3:
            return Promise.resolve([replacement]);
          case 4:
            return Promise.reject(readFailure);
          default:
            return Promise.resolve([]);
        }
      },
    },
  } as unknown as SidecarConnection;
  const theme = { subscribe: () => () => {} } as unknown as ThemeEngine;
  const reports: OperationReport[] = [];
  const box = new TerminalBox();
  box.toggle();
  const panel = createTerminalPanel(
    connection,
    "tstv1-a",
    theme,
    () => {},
    undefined,
    box,
    undefined,
    {
      target: { sessionID: "tstv1-a" },
      report: (value) => void reports.push(value),
    },
  );
  const hub = new CommandHub();
  let close: Promise<void> | undefined;
  hub.register({
    id: "terminal.close",
    title: "Close terminal",
    category: "Terminal",
    scope: "control",
    run: (context) => {
      close = panel.closeIndex(0, context.published);
      return close;
    },
  });
  const action = hub.control("terminal.close", undefined, {
    target: { label: "shell" },
    unshown: "The terminal did not close.",
    recovery: "Try again.",
  });
  try {
    await panel.start();
    await panel.closeIndex(0);
    assertEquals(reports.length, 1, "direct calls retain their failure sink");
    const rejected = await action.run();
    assert(rejected.kind === "failed");
    assertStrictEquals(rejected.feedback, panel.state.error);
    assertEquals(reports.length, 1, "the action consumer owns the toast");
    assertEquals(panel.state.closing, []);
    assertEquals(panel.terminals.state.list, [initial]);

    const staleRead = panel.terminals.refresh();
    await refreshStarted.promise;
    assertEquals(await action.run(), { kind: "shown" });
    await close;
    assertEquals(panel.terminals.state.list, []);
    assertEquals(checks, 2, "the close receipt paints without another list");
    await panel.terminals.refresh();
    assertEquals(panel.terminals.state.list, [replacement]);
    assertEquals(panel.state.closing, [], "the replacement can be closed");
    const oldClose = close;
    assertEquals(await action.run(), { kind: "shown" });
    await close;
    assertEquals(checks, 3, "the replacement closes without another list");
    await panel.terminals.refresh();
    const read = panel.terminals.state.read;
    assert(read.tag === "failed");
    assertStrictEquals(reports.at(-1)?.cause, readFailure);
    assertEquals(reports.length, 2, "the list failure has one sink");
    assert(read.cause.action);
    await read.cause.action.run();
    assertEquals(panel.terminals.state.read.tag, "empty");
    assertEquals(attempts, 4, "read retry does not repeat the mutation");
    listReply.resolve([]);
    await staleRead;
    await oldClose;
    assertEquals(panel.state.closing, []);
  } finally {
    listReply.resolve([]);
    panel.dispose();
  }
});

for (const code of ["terminal-unavailable", "method"]) {
  Deno.test(`terminal panel owns queued Run rejection for ${code}`, async () => {
    const box = new TerminalBox();
    const calls: string[] = [];
    const connection = {
      base: new URL("http://fixture/api/"),
      options: {},
      rpc: {
        call(method: string) {
          calls.push(method);
          return method === "terminal.list"
            ? Promise.resolve([])
            : Promise.reject(
              new RequestFailure({
                code,
                diagnosticID: "terminal-run-fixture",
                retry: "none",
                facts: { reason: "No terminal host" },
              }),
            );
        },
      },
    } as unknown as SidecarConnection;
    const theme = { subscribe: () => () => {} } as unknown as ThemeEngine;
    const panel = createTerminalPanel(
      connection,
      "tstv1-a",
      theme,
      () => {},
      undefined,
      box,
    );
    try {
      const run = box.run("echo sample");
      const rejection = assertRejects(() => run, FeedbackFailure);
      await panel.start();
      const cause = await rejection;
      assertStrictEquals(cause.feedback, panel.state.error);
      assertEquals(terminalRunFailureOwned(cause), true);
      assertEquals(calls, ["terminal.list", "terminal.create"]);
      assertEquals(
        box.unavailable,
        "Terminals are unavailable on this OTK server",
      );
      await panel.terminals.refresh();
      assertEquals(box.unavailable, undefined);
      assertEquals(panel.state.error, "");
    } finally {
      panel.dispose();
    }
  });
}

Deno.test("removing a pending terminal selection prepares the authoritative fallback", async () => {
  const terminal = (id: string): TerminalInfo => ({
    id,
    title: id,
    foreground: null,
    cols: 80,
    rows: 24,
    status: "running",
    exitCode: null,
    startedAt: 0,
  });
  let list = [terminal("1"), terminal("2")];
  const connection = {
    base: new URL("http://fixture/api/"),
    options: {},
    rpc: { call: () => Promise.resolve(list) },
  } as unknown as SidecarConnection;
  const theme = { subscribe: () => () => {} } as unknown as ThemeEngine;
  const panel = createTerminalPanel(connection, "tstv1-a", theme, () => {});
  try {
    await panel.start();
    assertEquals(panel.state.preparing, "1");
    list = [terminal("2")];
    await panel.terminals.refresh();
    assertEquals(panel.terminals.state.selected, "2");
    assertEquals(panel.state.preparing, "2");
    assertEquals(panel.wants("1"), false);
  } finally {
    panel.dispose();
  }
});

Deno.test("a failed selected pane rejects later programs until replaced", async () => {
  const connection = {
    base: new URL("http://fixture/api/"),
    options: {},
    rpc: { call: () => Promise.resolve([{ id: "1", status: "running" }]) },
  } as unknown as SidecarConnection;
  const theme = {
    subscribe: () => () => {},
    snapshot: () => ({}),
  } as unknown as ThemeEngine;
  const box = new TerminalBox();
  const panel = createTerminalPanel(
    connection,
    "tstv1-a",
    theme,
    () => {},
    undefined,
    box,
    () => Promise.reject(new Error("Renderer unavailable")),
  );
  try {
    await panel.start();
    const first = assertRejects(() => box.run("queued"), FeedbackFailure);
    const unmount = panel.mount("1", {} as HTMLElement);
    const failure = await first;
    const later = box.paste("later");
    const observed = later.catch((cause) => cause);
    assertEquals(box.runs.waiting, false);
    assertStrictEquals(await observed, failure);
    unmount();
    const replacement = box.run("replacement");
    const replaced = replacement.catch((cause) => cause);
    assert(box.runs.waiting, "a replacement pane can accept input again");
    box.close();
    assert(await replaced instanceof RequestFailure);
  } finally {
    box.close();
    panel.dispose();
    terminalSocketFor(connection).stop();
  }
});

for (const act of ["confirmRun", "cancelRun"] as const) {
  Deno.test(`${act} does not act on a same-terminal replacement during selection`, async () => {
    const channels: number[] = [];
    const socket = {
      readyState: WebSocket.CONNECTING,
      close() {},
      send(frame: string) {
        const message = JSON.parse(frame);
        if (message.t === "attach") channels.push(message.ch);
      },
    } as unknown as WebSocket & { readyState: number };
    const connection = {
      base: new URL("http://fixture/api/"),
      options: { socket: () => socket },
      rpc: {
        call: () =>
          Promise.resolve(["1", "2"].map((id) => ({ id, status: "running" }))),
      },
    } as unknown as SidecarConnection;
    const theme = {
      subscribe: () => () => {},
      snapshot: () => ({}),
    } as unknown as ThemeEngine;
    const box = new TerminalBox();
    const writes: string[] = [];
    const panel = createTerminalPanel(
      connection,
      "tstv1-a",
      theme,
      () => {},
      undefined,
      box,
      () =>
        Promise.resolve({
          sink: { reset() {}, resize() {}, write() {}, meta() {} },
          visible() {},
          theme() {},
          focus() {},
          paste: (text) => writes.push(`paste ${text}`),
          submit: () => writes.push("submit"),
          erase: () => writes.push("erase"),
          selection: () => "",
          linkAt: () => undefined,
          bracketedPaste: () => false,
          dispose() {},
        }),
    );
    try {
      await panel.start();
      panel.mount("1", {} as HTMLElement);
      panel.mount("2", {} as HTMLElement);
      await Promise.resolve();
      panel.select("2");
      Object.defineProperty(socket, "readyState", { value: WebSocket.OPEN });
      socket.onopen?.call(socket, new Event("open"));
      await panel.terminals.refresh();
      assertEquals(channels.length, 2);
      for (const ch of channels) {
        socket.onmessage?.call(
          socket,
          new MessageEvent("message", {
            data: JSON.stringify({
              t: "snapshot",
              ch,
              cols: 80,
              rows: 24,
              checkpoint: btoa("prompt"),
            }),
          }),
        );
      }
      assertEquals(panel.terminals.state.selected, "2");
      assert(box.runs.ready("1"));
      panel.select("1");
      await box.paste("original");
      panel.select("2");
      assertEquals(panel.pendingRun()?.terminalID, "1");
      let replacement: Promise<void> | undefined;
      const unsubscribe = panel.terminals.subscribe(({ selected }) => {
        if (selected !== "1") return;
        unsubscribe();
        replacement = box.paste("replacement");
      });
      panel[act]();
      assert(replacement);
      await replacement;
      assertEquals(writes, ["paste original", "erase", "paste replacement"]);
      assertEquals(panel.pendingRun()?.text, "replacement");
    } finally {
      panel.dispose();
      terminalSocketFor(connection).stop();
    }
  });
}

for (const restore of [true, false]) {
  const source = restore ? "restoring" : "auto-creating";
  Deno.test(`${source} a shell attaches without focusing it`, async () => {
    const terminal = (id: string): TerminalInfo => ({
      id,
      title: id,
      foreground: null,
      cols: 80,
      rows: 24,
      status: "running",
      exitCode: null,
      startedAt: 0,
    });
    const list = restore ? [terminal("1")] : [];
    const connection = {
      base: new URL("http://fixture/api/"),
      options: {
        socket: () => ({ readyState: WebSocket.CONNECTING, close() {} }),
      },
      rpc: {
        call(method: string) {
          if (method === "terminal.list") return Promise.resolve(list);
          if (method !== "terminal.create") throw new Error(method);
          const info = terminal(String(list.length + 1));
          list.push(info);
          return Promise.resolve(info);
        },
      },
    } as unknown as SidecarConnection;
    const theme = {
      subscribe: () => () => {},
      snapshot: () => ({}),
    } as unknown as ThemeEngine;
    const focused: string[] = [];
    const panel = createTerminalPanel(
      connection,
      "tstv1-a",
      theme,
      () => {},
      undefined,
      undefined,
      (element) =>
        Promise.resolve({
          sink: { reset() {}, resize() {}, write() {}, meta() {} },
          visible() {},
          theme() {},
          focus: () => focused.push(element.id),
          paste() {},
          submit() {},
          erase() {},
          selection: () => "",
          linkAt: () => undefined,
          bracketedPaste: () => false,
          dispose() {},
        }),
    );
    try {
      await panel.start();
      panel.mount("1", { id: "1" } as HTMLElement);
      await Promise.resolve();
      assertEquals(panel.terminals.state.retained, ["1"]);
      assertEquals(focused, []);
      panel.selectIndex(0);
      assertEquals(focused, ["1"]);
      await panel.create();
      panel.mount("2", { id: "2" } as HTMLElement);
      await Promise.resolve();
      assertEquals(panel.terminals.state.selected, "2");
      assertEquals(focused, ["1", "2"]);
    } finally {
      panel.dispose();
      terminalSocketFor(connection).stop();
    }
  });
}

Deno.test("terminal Add to prompt uses composer paste rules for short inline and summarized text", () => {
  const short = applyPastedText(
    emptyDraft(),
    "original output\r\n  indented\r\n",
    0,
    0,
    true,
  );
  assertEquals(short.draft.chips, []);
  assertEquals(short.draft.input, "original output\n  indented\n");
  assertEquals(short.caret, "original output\n  indented\n".length);
  assertEquals(serialize(short.draft), [{
    kind: "text",
    text: "original output\n  indented\n",
  }]);

  const long = applyPastedText(
    { ...emptyDraft(), input: "prefix " },
    "line one\r\nline two\r\nline three",
    7,
    7,
    true,
  );
  assertEquals(long.draft.chips.length, 1);
  assertEquals(long.draft.chips[0].label, "Pasted 3 lines");
  assertEquals(long.caret, long.draft.chips[0].end! + 1);
  assertEquals(serialize(long.draft), [{
    kind: "text",
    text: "prefix line one\nline two\nline three ",
  }]);

  const unsummarized = applyPastedText(
    emptyDraft(),
    "line one\nline two\nline three",
    99,
    99,
    false,
  );
  assertEquals(unsummarized.draft.chips, []);
  assertEquals(unsummarized.draft.input, "line one\nline two\nline three");
  assertEquals(unsummarized.caret, "line one\nline two\nline three".length);
});

Deno.test("terminal tabs retain pane factories by identity through title updates and closure", () => {
  const terminal = (id: string, title: string): TerminalInfo => ({
    id,
    title,
    foreground: null,
    cols: 80,
    rows: 24,
    status: "running",
    exitCode: null,
    startedAt: 0,
  });
  let list = [terminal("1", "bash"), terminal("2", "bash")];
  const tabs = terminalTabs(
    () => list,
    (id) => list.find((info) => info.id === id)!.title,
    (id) => ({ id }),
  );
  const old = tabs();
  list = [terminal("2", "changed")];
  assertStrictEquals(tabs()[0], old[1]);
  assertStrictEquals(tabs()[0].panel, old[1].panel);
  assertEquals(tabs()[0].label, "changed");
});

Deno.test("terminal selection keeps embedded backtick fences literal through paste chip serialization", () => {
  const selected = "before\n```\nnot prompt prose\n`````text\nafter";
  const pasted = applyPastedText(emptyDraft(), selected, 0, 0, true);
  assertEquals(pasted.draft.chips.length, 1);
  assertEquals(pasted.draft.chips[0].label, "Pasted 5 lines");
  assertEquals(pasted.caret, pasted.draft.chips[0].end! + 1);
  assertEquals(serialize(pasted.draft), [{
    kind: "text",
    text: selected + " ",
  }]);
});

Deno.test("local terminal keyboard ownership precedes global Escape and inPrompt bindings", () => {
  let invoked = 0;
  const hub = new CommandHub();
  hub.register({
    id: "test.close",
    title: "Close",
    category: "Test",
    run: () => {
      invoked++;
    },
  });
  const keyboard = createKeyboard(hub, () => {});
  keyboard.layer("test.close");
  keyboard.keymap.bind({
    id: "test.binding",
    command: "test.close",
    key: "Escape",
    inPrompt: true,
  });
  const target = {
    closest: (selector: string) =>
      selector.includes("data-otk-keyboard") ? {} : null,
  } as unknown as EventTarget;
  const event = {
    key: "Escape",
    target,
    preventDefault: () => {
      throw new Error("Global owner consumed terminal input");
    },
  };
  assertEquals(keyboard.close(event), false);
  assertEquals(keyboard.keymap.dispatch(event), false);
  assertEquals(invoked, 0);
});
