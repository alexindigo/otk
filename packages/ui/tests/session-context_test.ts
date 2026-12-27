// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { CommandHub, createSessionRename, type Selection } from "@otk/client";
import { registerSessionTargetCommands } from "../shell/commands/sessions.ts";
import { registerSessionActionCommands } from "../shell/commands/session-actions.ts";
import type { SessionRevert } from "@otk/client";

Deno.test("code revert and archive contributions require independent capabilities and capture the menu target", async () => {
  const commands = new CommandHub(), calls: unknown[] = [];
  const target = {
    sidecarId: "one",
    sessionID: "source",
    directory: "/p",
    title: "Source",
  };
  let available = false, archived: boolean | undefined = false;
  const revert: SessionRevert = {
    state: {},
    matches: () => true,
    ready: () => undefined,
    confirm: () => Promise.resolve(),
    cancel() {},
    retry: () => Promise.resolve(),
    dismiss() {},
    revertTo: (id, code) => {
      calls.push([id, code]);
      return Promise.resolve();
    },
    restore: () => Promise.resolve(),
    undo: () => Promise.resolve(),
    redo: () => Promise.resolve(),
    hasPrompt: () => true,
    strip: () => undefined,
    dispose() {},
  };
  const release = registerSessionActionCommands(commands, {
    available: () => true,
    current: () => target,
    rename: createSessionRename({ rename: () => Promise.resolve() }),
    remove: () => Promise.resolve(true),
    working: () => false,
    helpers: () => 0,
    confirmFork: () => Promise.resolve(),
    revert,
    revertAvailable: (_target, capability) =>
      capability === "revert" || available,
    archiveAvailable: () => available,
    archived: () => archived,
    archive: (captured, value) => {
      calls.push([captured, value]);
      archived = value;
      return Promise.resolve();
    },
  });
  const prompt = () =>
    commands.contextActions({
      kind: "prompt",
      data: { ...target, messageID: "boundary" },
    });
  const session = () =>
    commands.contextActions({ kind: "session", data: target });
  assertEquals(prompt().map((c) => c.title), ["Revert from here"]);
  assertEquals(session().some((c) => c.id === "session.archive"), false);
  available = true;
  assertEquals(prompt().map((c) => c.title), [
    "Revert from here",
    "Revert code changes",
  ]);
  await commands.runContext(
    prompt().find((c) => c.id === "prompt.revertCode")!,
  );
  assertEquals(calls.at(-1), ["boundary", true]);
  await commands.runContext(session().find((c) => c.id === "session.archive")!);
  assertEquals(calls.at(-1), [target, true]);
  assertEquals(session().some((c) => c.id === "session.archive"), false);
  assertEquals(session().some((c) => c.id === "session.unarchive"), true);
  archived = undefined;
  assertEquals(
    session().some((c) =>
      c.id === "session.archive" || c.id === "session.unarchive"
    ),
    false,
  );
  release();
});

Deno.test("pending Restore has one descriptive registry action for palette, slash and context", async () => {
  const commands = new CommandHub(),
    target = {
      sidecarId: "one",
      sessionID: "a",
      title: "Source",
      directory: "/p",
    };
  let pending = true, restores = 0;
  const release = registerSessionActionCommands(commands, {
    available: () => true,
    current: () => target,
    rename: createSessionRename({ rename: () => Promise.resolve() }),
    working: () => false,
    helpers: () => 0,
    remove: () => Promise.resolve(true),
    confirmFork: () => Promise.resolve(),
    rolledBack: () => pending,
    revertAvailable: () => true,
    revert: {
      state: {},
      matches: () => true,
      ready: () => undefined,
      confirm: () => Promise.resolve(),
      cancel() {},
      retry: () => Promise.resolve(),
      dismiss() {},
      revertTo: () => Promise.resolve(),
      undo: () => Promise.resolve(),
      redo: () => Promise.resolve(),
      restore: () => {
        restores++;
        return Promise.resolve();
      },
      hasPrompt: () => true,
      strip: () => undefined,
      dispose() {},
    },
  });
  try {
    assertEquals(commands.resolveSlash("restore"), "session.restore");
    const row = commands.list().find((row) =>
      row.cmd.id === "session.restore"
    )!;
    assertEquals(row.cmd.title, "Restore conversation");
    assertEquals(row.enabled, true);
    const invocation = commands.parse("restore", "")!;
    await commands.run(invocation.id, invocation.args);
    assertEquals(restores, 1);
    assertEquals(
      commands.contextActions({ kind: "session", data: target })
        .find((action) => action.id === "session.restore")?.title,
      "Restore conversation",
    );
    pending = false;
    assertEquals(commands.enabled("session.restore"), false);
  } finally {
    release();
  }
});

for (
  const [working, helpers, expected] of [
    [false, 0, "Press again to delete"],
    [false, 1, "Press again to delete, including 1 helper"],
    [false, 3, "Press again to delete, including 3 helpers"],
    [true, 0, "Press again to stop and delete"],
    [true, 1, "Press again to stop and delete, including 1 helper"],
    [true, 3, "Press again to stop and delete, including 3 helpers"],
  ] as const
) {
  Deno.test(`armed Delete label working=${working} helpers=${helpers}`, () => {
    const commands = new CommandHub();
    const release = registerSessionActionCommands(commands, {
      available: () => true,
      rename: createSessionRename({ rename: () => Promise.resolve() }),
      working: () => working,
      helpers: () => helpers,
      remove: () => Promise.resolve(true),
      current: () => undefined,
      confirmFork: () => Promise.resolve(),
    });
    try {
      const actions = commands.contextActions({
        kind: "session",
        data: {
          sidecarId: "server",
          sessionID: "session",
          directory: "/p",
          title: "Title",
        },
      });
      assertEquals(
        actions.find((action) => action.id === "session.delete")?.confirm,
        expected,
      );
    } finally {
      release();
    }
  });
}

Deno.test("session context transitions: current-place no-ops vanish, background and cross-server actions retain captured effects", async () => {
  const commands = new CommandHub();
  const target = { sidecarId: "one", sessionID: "same" };
  let current: Selection | undefined = target,
    exists = true,
    connected = true;
  const effects: unknown[] = [];
  const release = registerSessionTargetCommands(commands, {
    current: () => current,
    exists: () => exists,
    connected: () => connected,
    open: (value) => {
      current = value;
      effects.push(["open", value]);
      return true;
    },
    close: (value = current) => {
      effects.push(["close", value]);
      return Promise.resolve(true);
    },
    hasNested: () => true,
    closeNested: (value) => {
      effects.push(["close nested", value]);
      return Promise.resolve(true);
    },
  });
  const items = () =>
    commands.contextActions({ kind: "session", data: target });
  const titles = () => items().map((item) => item.title);
  assertEquals(titles(), ["Close session"]);
  assertEquals(
    commands.contextActions({ kind: "session", data: undefined }),
    [],
  );
  assertEquals(
    commands.list().find((c) => c.cmd.id === "session.close")?.cmd.title,
    "Close session",
  );
  await commands.runContext(items()[0]);
  assertEquals(effects, [["close", target]]);
  assertEquals(titles(), ["Close session"]);
  current = { sidecarId: "one", sessionID: "other" };
  assertEquals(titles(), ["Open", "Close session"]);
  const [open] = items();
  await commands.runContext(open);
  assertEquals(current, target);
  assertEquals(titles(), ["Close session"]);
  await assertRejects(
    () => commands.runContext(open),
    Error,
    "no longer available",
  );
  // Same session ID on another sidecar is not the same place.
  current = { sidecarId: "two", sessionID: "same" };
  assertEquals(titles(), ["Open", "Close session"]);
  connected = false;
  assertEquals(titles(), ["Open"]);
  exists = false;
  assertEquals(titles(), []);
  exists = connected = true;
  current = target;
  // Visible controls can still re-select, independently of context projection.
  await commands.run("session.open-target", target);
  assertEquals(effects.at(-1), ["open", target]);
  assertEquals(titles(), ["Close session"]);
  await commands.runContext(
    items().find((item) => item.title === "Close session")!,
  );
  assertEquals(effects.at(-1), ["close", target]);
  const row = { ...target, origin: "row" };
  const menu = commands.contextActions({ kind: "session", data: row });
  assertEquals(menu.map((item) => item.title), [
    "Close session",
    "Close All Nested Sessions",
  ]);
  await commands.runContext(menu[1]);
  assertEquals(effects.at(-1), ["close nested", row]);
  release();
  assertEquals(items(), []);
});

Deno.test("automatic unopened helper context menu omits Close session until opened", () => {
  const commands = new CommandHub();
  const helper = { sidecarId: "one", sessionID: "auto-helper" };
  let closeEligible = false;
  const release = registerSessionTargetCommands(commands, {
    current: () => ({ sidecarId: "one", sessionID: "parent" }),
    exists: () => true,
    connected: () => true,
    eligible: () => ({ live: true, close: closeEligible }),
    open: () => true,
    close: () => Promise.resolve(true),
    hasNested: () => false,
    closeNested: () => Promise.resolve(true),
  });
  try {
    const titles = () =>
      commands.contextActions({ kind: "session", data: helper }).map((item) =>
        item.title
      );
    assertEquals(titles(), ["Open"]);
    closeEligible = true;
    assertEquals(titles(), ["Open", "Close session"]);
  } finally {
    release();
  }
});

Deno.test("fork commands share availability and capture complete reply boundaries", async () => {
  const commands = new CommandHub();
  const target = {
    sidecarId: "one",
    sessionID: "source",
    title: "Source",
    directory: "/p",
  };
  let available = true;
  const calls: unknown[] = [];
  const release = registerSessionActionCommands(commands, {
    available: () => available,
    current: () => target,
    rename: createSessionRename({ rename: () => Promise.resolve() }),
    remove: () => Promise.resolve(true),
    working: () => false,
    helpers: () => 0,
    confirmFork: (target, through) => {
      calls.push([target, through]);
      return Promise.resolve();
    },
  });
  try {
    const data = {
      ...target,
      messageID: "first",
      lastID: "last",
      completed: false,
    };
    assertEquals(commands.contextActions({ kind: "reply", data }), []);
    data.completed = true;
    await commands.runContext(
      commands.contextActions({ kind: "reply", data })[0],
    );
    assertEquals(calls, [[
      { sidecarId: "one", sessionID: "source" },
      { messageID: "first", lastID: "last" },
    ]]);
    assertEquals(
      commands.contextActions({ kind: "reply", data: { ...data, lastID: "" } }),
      [],
    );
    await commands.run("session.fork");
    assertEquals(calls.at(-1), [target, undefined]);
    available = false;
    assertEquals(commands.contextActions({ kind: "reply", data }), []);
    assertEquals(
      commands.contextActions({ kind: "session", data: target }),
      [],
    );
    await assertRejects(
      () => commands.run("session.fork"),
      Error,
      "unavailable",
    );
  } finally {
    release();
  }
});
