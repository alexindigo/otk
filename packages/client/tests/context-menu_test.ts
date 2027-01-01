// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { CommandHub, contextGroups } from "@otk/client";

Deno.test("context action publication preserves equal actions but not a re-registered owner", () => {
  const commands = new CommandHub();
  const definition = {
    id: "fixture.action",
    title: "Action",
    category: "Test",
    context: { kind: "fixture" },
    run: () => {},
  };
  const release = commands.register(definition);
  const target = () => ({ kind: "fixture", data: { id: "record" } });
  const first = commands.contextActionPublication(undefined, target(), [
    definition.id,
  ]);
  assertEquals(first.length, 1);
  assertStrictEquals(
    commands.contextActionPublication(first, target(), [definition.id]),
    first,
  );
  release();
  commands.register({ ...definition, run: () => {} });
  const replacement = commands.contextActionPublication(first, target(), [
    definition.id,
  ]);
  assertEquals(replacement, first);
  assertNotStrictEquals(replacement[0], first[0]);
});

Deno.test("context commands: captured targets, hidden contributions, grouping, availability and release", async () => {
  const commands = new CommandHub();
  let available = true, received = "";
  const release = commands.register({
    id: "session.close",
    title: "Close tab",
    category: "Session",
    arguments: { type: "object", properties: { id: { type: "string" } } },
    context: { kind: "session", destructive: true },
    enabled: (_ctx, input?: { id: string }) => available && !!input?.id,
    run: (_ctx, input: { id: string }) => {
      received = input.id;
    },
  });
  commands.register({
    id: "session.copy",
    arguments: { type: "object", properties: { id: { type: "string" } } },
    title: "Copy title",
    category: "Session",
    context: {
      kind: "session",
      title: (input: { id: string }) => `Copy ${input.id}`,
    },
    run: () => {},
  });
  for (const kind of ["code", "message", "app"]) {
    commands.register({
      id: kind,
      title: kind,
      category: kind,
      context: { kind },
      run: () => {},
    });
  }
  const groups = contextGroups(commands, [
    { kind: "missing", data: {} },
    { kind: "code", data: "source" },
    { kind: "session", data: { id: "origin" } },
    { kind: "message", data: {} },
  ]);
  assertEquals(groups.map((group) => group.map((action) => action.id)), [
    ["code"],
    ["session.copy", "session.close"],
  ]);
  assertEquals(groups[1][0].title, "Copy origin");
  assertEquals("run" in groups[1][1], false);
  available = false;
  await assertRejects(
    () => commands.run(groups[1][1].id, groups[1][1].args),
    Error,
    "unavailable",
  );
  assertEquals(received, "");
  assertEquals(
    commands.contextActions({ kind: "session", data: { id: "origin" } }).map((
      action,
    ) => action.id),
    ["session.copy"],
  );
  available = true;
  await commands.run(groups[1][1].id, groups[1][1].args);
  assertEquals(received, "origin");
  release();
  assertEquals(
    commands.contextActions({ kind: "session", data: { id: "origin" } }).map((
      action,
    ) => action.id),
    ["session.copy"],
  );
  assertEquals(
    contextGroups(commands, []).map((group) =>
      group.map((action) => action.id)
    ),
    [["app"]],
  );
  assertEquals(contextGroups(commands, [{ kind: "missing", data: {} }]), []);
});

Deno.test("context contributions: one command projects multiple independently available items and rechecks their current args", async () => {
  const commands = new CommandHub();
  type Input = { session: string; task?: string };
  let tasks = ["one", "two"], received: Input | undefined;
  commands.register({
    id: "task.add",
    title: "Add to task",
    category: "Task",
    arguments: { type: "object" },
    context: {
      kind: "session",
      arguments: {
        type: "object",
        properties: { session: { type: "string" } },
      },
      items: (input: Input) =>
        tasks.map((task) => ({
          key: task,
          title: `Add to ${task}`,
          args: { ...input, task },
        })),
    },
    enabled: (_ctx, input?: Input) => input?.task !== "two",
    run: (_ctx, input: Input) => {
      received = input;
    },
  });
  const [item] = commands.contextActions({
    kind: "session",
    data: { session: "origin" },
  });
  assertEquals(
    commands.contextActions({ kind: "session", data: { session: "origin" } })
      .map((item) => item.title),
    ["Add to one"],
  );
  await commands.runContext(item);
  assertEquals(received, { session: "origin", task: "one" });
  tasks = ["two"];
  await assertRejects(
    () => commands.runContext(item),
    Error,
    "This action is no longer available.",
  );
  assertEquals(commands.list().map((row) => row.cmd.id), ["task.add"]);
});

Deno.test("context invocation: released or replaced command owners cannot consume an old action", async () => {
  const commands = new CommandHub();
  let received = "";
  const definition = {
    id: "reply.copy",
    title: "Copy reply",
    category: "Reply",
    arguments: { type: "string" as const },
    context: { kind: "reply" },
    run: (_ctx: unknown, text: string) => {
      received = text;
    },
  };
  const release = commands.register(definition);
  const [action] = commands.contextActions({
    kind: "reply",
    data: "old reply",
  });
  release();
  commands.register(definition);
  await assertRejects(
    () => commands.runContext(action),
    Error,
    "This action is no longer available.",
  );
  assertEquals(received, "");
});

Deno.test("context areas: concrete actions suppress area tails, unavailable things fall back to area but never app", async () => {
  const commands = new CommandHub();
  for (
    const kind of [
      "code",
      "reply",
      "project",
      "session",
      "projects",
      "panel",
      "composer",
      "app",
    ]
  ) {
    commands.register({
      id: kind,
      title: kind,
      category: "Test",
      arguments: { type: "unknown", optional: true },
      context: { kind },
      run: (_ctx, data: unknown) => data,
    });
  }
  const ids = (targets: Parameters<typeof contextGroups>[1]) =>
    contextGroups(commands, targets).map((group) =>
      group.map((action) => action.id)
    );
  const area = (kind: string) => ({ kind, area: true, data: "captured" });
  for (const kind of ["projects", "panel", "session", "composer"]) {
    assertEquals(ids([area(kind)]), [[kind], ["app"]]);
  }
  assertEquals(ids([{ kind: "project", data: {} }, area("projects")]), [[
    "project",
  ]]);
  assertEquals(
    ids([
      { kind: "code", data: {} },
      { kind: "reply", data: {} },
      area("session"),
    ]),
    [["code"], ["reply"]],
  );
  assertEquals(ids([{ kind: "missing", data: {} }, area("projects")]), [[
    "projects",
  ]]);
  assertEquals(ids([area("missing")]), [["app"]]);
  assertEquals(ids([area("projects"), area("panel")]), [["projects"], ["app"]]);
  const [action] = contextGroups(commands, [area("session")])[0];
  assertEquals(await commands.runContext<string>(action), "captured");
});

Deno.test("context areas: one command serves several kinds and shared app actions appear only in the most specific group", async () => {
  const commands = new CommandHub();
  const kinds = ["panel", "app"];
  let calls = 0;
  commands.register({
    id: "new",
    title: "New session",
    category: "Test",
    context: { kind: kinds },
    run: () => ++calls,
  });
  kinds.length = 0;
  commands.register({
    id: "palette",
    title: "Palette",
    category: "Test",
    context: { kind: "app" },
    run: () => {},
  });
  const groups = contextGroups(commands, [{
    kind: "panel",
    area: true,
    data: undefined,
  }]);
  assertEquals(groups.map((group) => group.map((action) => action.id)), [[
    "new",
  ], ["palette"]]);
  await commands.runContext(groups[0][0]);
  assertEquals(calls, 1);
  assertEquals(
    commands.contextActions({ kind: "app", data: undefined }).map((action) =>
      action.id
    ),
    ["new", "palette"],
  );
});

Deno.test("context presentation uses the invocation owner's argument and availability admission", () => {
  const commands = new CommandHub();
  let available = true;
  const presented: string[] = [];
  commands.register({
    id: "session.target",
    title: "Target",
    category: "Session",
    arguments: {
      type: "object",
      properties: { sidecarId: { type: "string" } },
    },
    context: {
      kind: "session",
      title: (target: { sidecarId: string }) => {
        presented.push(`title:${target.sidecarId}`);
        return `Target ${target.sidecarId}`;
      },
      confirm: (target: { sidecarId: string }) => {
        presented.push(`confirm:${target.sidecarId}`);
        return `Confirm ${target.sidecarId}`;
      },
    },
    enabled: () => available,
    run: () => {},
  });
  // A session area survives while its resource is reloading. It is not yet a
  // command target, so no target-dependent presentation may dereference it.
  for (const data of [undefined, null, {}, { sidecarId: 42 }]) {
    assertEquals(commands.contextActions({ kind: "session", data }), []);
  }
  const target = { kind: "session", data: { sidecarId: "native" } };
  available = false;
  assertEquals(commands.contextActions(target), []);
  assertEquals(presented, []);
  available = true;
  const [action] = commands.contextActions(target);
  assertEquals(action.title, "Target native");
  assertEquals(action.confirm, "Confirm native");
  assertEquals(presented, ["title:native", "confirm:native"]);
});

Deno.test("context item factories admit source targets separately from generated invocation arguments", () => {
  const commands = new CommandHub();
  let projections = 0;
  commands.register({
    id: "task.projected",
    title: "Add to task",
    category: "Session",
    arguments: {
      type: "object",
      properties: {
        sidecarId: { type: "string" },
        taskID: { type: "string" },
      },
    },
    context: {
      kind: "session",
      arguments: {
        type: "object",
        properties: { sidecarId: { type: "string" } },
      },
      items: (target: { sidecarId: string; taskID?: string }) => {
        projections++;
        return [{
          key: "task",
          title: `Add ${target.sidecarId}`,
          args: { ...target, taskID: "selected" },
        }];
      },
    },
    run: () => {},
  });
  for (const data of [undefined, null, {}, { sidecarId: 42 }]) {
    assertEquals(commands.contextActions({ kind: "session", data }), []);
  }
  assertEquals(projections, 0);
  const [action] = commands.contextActions({
    kind: "session",
    data: { sidecarId: "native" },
  });
  assertEquals(projections, 1);
  assertEquals(action.args, { sidecarId: "native", taskID: "selected" });
});

Deno.test("contextActions forwards optional tooltip and supports distinct target and invocation argument types", async () => {
  const commands = new CommandHub();
  type SourceTarget = { sidecarId: string; path: string };
  type GrantArgs = { sidecarId: string; path: string; scope: string };
  let invoked: GrantArgs | undefined;
  commands.register<GrantArgs, void, SourceTarget>({
    id: "folder.allow",
    title: "Allow folder",
    category: "File",
    arguments: { type: "object" },
    context: {
      kind: "file",
      arguments: { type: "object" },
      items: (target) => [
        {
          key: "session",
          title: "Allow folder: This session",
          tooltip: `Allow files from ${target.path} in this session.`,
          args: { ...target, scope: "session" },
        },
        {
          key: "all",
          title: "Allow folder: All sessions",
          args: { ...target, scope: "all" },
        },
      ],
    },
    run: (_ctx, args) => {
      invoked = args;
    },
  });

  const actions = commands.contextActions({
    kind: "file",
    data: { sidecarId: "local", path: "~/Downloads" },
  });
  assertEquals(actions.length, 2);
  assertEquals(
    actions[0].tooltip,
    "Allow files from ~/Downloads in this session.",
  );
  assertEquals("tooltip" in actions[1], false);
  await commands.runContext(actions[0]);
  assertEquals(invoked, {
    sidecarId: "local",
    path: "~/Downloads",
    scope: "session",
  });
});
