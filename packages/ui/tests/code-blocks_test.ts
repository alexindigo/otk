// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type CodeBlockSource,
  CommandHub,
  type SidecarConnection,
  terminalBoxFor,
} from "@otk/client";
import { registerCodeBlockCommands } from "../features/code-blocks.tsx";
import { CODE_CONTROLS, TEXT_SNIPPET } from "../features/content-target.ts";
import { selectedContextTargets } from "../features/context-menu.ts";

Deno.test("every snippet Copy has one paired terminal menu item", () => {
  const hub = new CommandHub();
  const conn = {} as SidecarConnection;
  registerCodeBlockCommands(hub, () => conn);
  const sources: CodeBlockSource[] = [
    { kind: "fence", text: "x" },
    { kind: "fence", text: "x", lang: "xml" },
    { kind: "fence", text: "x", lang: "bash" },
    { kind: "command", text: "x" },
    { kind: "request", text: "x" },
    { kind: "output", text: "x" },
    { kind: "file", text: "x", startLine: 1 },
    {
      kind: "diff",
      file: { status: "modified", hunks: [], additions: 1, deletions: 0 },
      hunk: {
        newStart: 1,
        newLines: 1,
        oldStart: 1,
        oldLines: 0,
        lines: [{ kind: "add", text: "x", newNo: 1 }],
      },
    },
  ];
  for (const data of [{ snippet: "x" }, ...sources.map((code) => ({ code }))]) {
    const target = {
      kind: TEXT_SNIPPET,
      data: { ...data, sessionID: "session" },
    };
    assertEquals(hub.contextActions(target).map((item) => item.title), [
      "Copy",
      "Send to terminal: x",
    ]);
    const [copy, run] = hub.contextActions(target, false, { optionHeld: true });
    assertEquals(copy.title, "Copy");
    assertEquals(run.title, "Run in terminal: x");
    assertEquals(run.key, hub.contextActions(target)[1].key);
  }
  const buttons = hub.contextActions({
    kind: CODE_CONTROLS,
    data: { code: sources[2], sessionID: "session" },
  });
  assertEquals(buttons.map((item) => item.title), ["Copy", "Send to terminal"]);
  assertEquals(buttons[1].optionActivation, true);
  const optionButtons = hub.contextActions(
    {
      kind: CODE_CONTROLS,
      data: { code: sources[2], sessionID: "session" },
    },
    false,
    { optionHeld: true },
  );
  assertEquals(optionButtons.map((item) => item.title), [
    "Copy",
    "Run in terminal",
  ]);
  assertEquals(optionButtons[1].key, buttons[1].key);
  const target = { kind: TEXT_SNIPPET, data: { code: sources[0] } };
  assertEquals(
    hub.contextActions(target)[1].unavailable,
    "This block has no session terminal",
  );
  terminalBoxFor(conn, "session").markUnavailable("No host");
  assertEquals(
    hub.contextActions({
      ...target,
      data: { ...target.data, sessionID: "session" },
    })[1].unavailable,
    "No host",
  );
});

Deno.test("the same captured action sends or runs verbatim using the invocation's modifier", async () => {
  const hub = new CommandHub();
  const conn = {} as SidecarConnection;
  registerCodeBlockCommands(hub, () => conn);
  const { runs } = terminalBoxFor(conn, "session");
  const writes: string[] = [];
  const text = "  x\n  y  ";
  runs.attach({
    terminalID: "term",
    bracketedPaste: () => true,
    paste: (text) => writes.push(text),
    submit: () => writes.push("Enter"),
    erase: () => writes.push("erase"),
  });
  const [, send] = hub.contextActions({
    kind: TEXT_SNIPPET,
    data: { code: { kind: "fence", lang: "xml", text }, sessionID: "session" },
  });
  const stop = terminalBoxFor(conn, "session").subscribe(() =>
    runs.deliver("term")
  );
  try {
    await hub.runContext(send);
    assertEquals(writes, [text]);
    assertEquals(runs.pending?.text, text);
    assert(runs.cancel());
    await hub.runContext(send, { optionHeld: true });
    assertEquals(writes, [text, "erase", text, "Enter"]);
    assertEquals(runs.pending, undefined);
  } finally {
    stop();
  }
});

Deno.test("selection replaces the snippet but retains the originating session", () => {
  const origin = { sessionID: "session", sidecarId: "remote" };
  const outer = { kind: "reply", data: origin };
  const inline = { kind: TEXT_SNIPPET, data: { ...origin, snippet: "span" } };
  for (const targets of [[inline, outer], [outer]]) {
    assertEquals(selectedContextTargets(targets, "chosen text"), [
      { kind: TEXT_SNIPPET, data: { ...origin, snippet: "chosen text" } },
      outer,
    ]);
    assertEquals(selectedContextTargets(targets, ""), targets);
  }
  assertEquals(selectedContextTargets([], "global"), [
    { kind: "selection", data: { text: "global" } },
  ]);
});

Deno.test("code.run sends shell and console blocks for review by default and runs only with optionHeld", async () => {
  const hub = new CommandHub();
  const conn = {} as SidecarConnection;
  registerCodeBlockCommands(hub, () => conn);
  const box = terminalBoxFor(conn, "session");
  const { runs } = box;
  const writes: string[] = [];
  runs.attach({
    terminalID: "term",
    bracketedPaste: () => true,
    paste: (text) => writes.push(text),
    submit: () => writes.push("Enter"),
    erase: () => writes.push("erase"),
  });
  const stop = box.subscribe(() => runs.deliver("term"));
  try {
    const [, sendButton] = hub.contextActions({
      kind: CODE_CONTROLS,
      data: {
        code: { kind: "fence", lang: "bash", text: "echo one\n  echo two\n" },
        sessionID: "session",
      },
    });
    await hub.runContext(sendButton);
    assertEquals(writes, ["echo one\n  echo two"]);
    assertEquals(runs.pending?.text, "echo one\n  echo two");

    await hub.runContext(sendButton, { optionHeld: true });
    assertEquals(writes, [
      "echo one\n  echo two",
      "erase",
      "echo one\n  echo two",
      "Enter",
    ]);
    assertEquals(runs.pending, undefined);

    writes.length = 0;
    const [, consoleButton] = hub.contextActions({
      kind: CODE_CONTROLS,
      data: {
        code: {
          kind: "fence",
          lang: "console",
          text: "$ echo c1\nnoise\n$ echo c2\n",
        },
        sessionID: "session",
      },
    });
    await hub.runContext(consoleButton);
    assertEquals(writes, ["echo c1\necho c2"]);
    assertEquals(runs.pending?.text, "echo c1\necho c2");
    assert(runs.cancel());

    writes.length = 0;
    const [, commandButton] = hub.contextActions({
      kind: CODE_CONTROLS,
      data: {
        code: { kind: "command", text: "echo solo\r\n" },
        sessionID: "session",
      },
    });
    await hub.runContext(commandButton);
    assertEquals(writes, ["echo solo"]);
    assertEquals(runs.pending?.text, "echo solo");
  } finally {
    stop();
  }
});
