// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { CommandHub } from "@otk/client";

Deno.test("private commands remain dispatchable but do not appear in public discovery", async () => {
  const hub = new CommandHub();
  let calls = 0;
  const close = {
    id: "--otk-close",
    title: "Close control",
    category: "Controls",
    userFacing: false,
    run: () => calls++,
  };
  hub.register(close);
  hub.register({ id: "open", title: "Open", category: "Controls", run() {} });
  assertEquals(hub.availableCommands().map(({ id }) => id), ["open"]);
  assertEquals(hub.enabled(close.id), true);
  await hub.run(close.id);
  assertEquals(calls, 1);
});

Deno.test("command discovery does not construct errors for unavailable inputs", () => {
  const hub = new CommandHub();
  hub.register({
    id: "copy.record",
    title: "Copy record",
    category: "Record",
    arguments: { type: "object" },
    run() {},
  });
  hub.register({
    id: "copy.record.binding",
    title: "Copy record binding",
    category: "Record",
    action: "copy.record",
    run() {},
  });
  const NativeError = globalThis.Error;
  let errors = 0;
  const projected = (() => {
    try {
      globalThis.Error = new Proxy(NativeError, {
        construct(target, args, constructor) {
          errors++;
          return Reflect.construct(target, args, constructor);
        },
      });
      return { rows: hub.availableCommands(), listed: hub.list() };
    } finally {
      globalThis.Error = NativeError;
    }
  })();
  assertEquals(projected.rows, []);
  assertEquals(projected.listed.map(({ availability }) => availability), [
    { available: false, reason: "Invalid arguments: expected object" },
    { available: false, reason: "Invalid arguments: expected object" },
  ]);
  assertEquals(
    errors,
    0,
    "Inspecting availability must not build error stacks",
  );
});

Deno.test("commands: invocation context, args, enabled state, metadata and owned unregister", async () => {
  let session = "one", calls = 0;
  const hub = new CommandHub(() => ({ session }), () => ["Mod+k"]);
  const release = hub.register({
    id: "external.run",
    title: "Run",
    category: "External",
    name: "run",
    aliases: ["go"],
    arguments: { type: "object", properties: { delta: { type: "number" } } },
    enabled: (ctx) => ctx.session !== "blocked",
    run: (ctx, args: { delta: number }) => {
      calls += args.delta;
      return ctx.session;
    },
  });
  session = "two";
  assertEquals(await hub.run<string>("external.run", { delta: 3 }), "two");
  assertEquals(calls, 3);
  assertEquals(hub.resolveSlash("go"), "external.run");
  assertEquals(hub.list()[0].keys, ["Mod+k"]);
  session = "blocked";
  assertEquals(hub.list()[0].enabled, false);
  await assertRejects(
    () => hub.run("external.run", { delta: 5 }),
    Error,
    "unavailable",
  );
  assertEquals(calls, 3);
  assertThrows(() =>
    hub.register({
      id: "external.run",
      title: "Duplicate",
      category: "External",
      run: () => {},
    })
  );
  release();
  hub.register({
    id: "external.run",
    title: "Replacement",
    category: "External",
    run: () => 42,
  });
  release();
  assertEquals(await hub.run<number>("external.run"), 42);
  hub.unregister("external.run");
  await assertRejects(() => hub.run("external.run"), Error, "Unknown command");
});
Deno.test("commands: async errors propagate to invocation owner and registries stay independent", async () => {
  const one = new CommandHub(), two = new CommandHub();
  let changes = 0;
  const stop = one.subscribe(() => changes++);
  const release = one.register({
    id: "fail",
    title: "Fail",
    category: "External",
    run: () => Promise.reject(new Error("owner error")),
  });
  assertEquals(one.list().map((row) => row.cmd.id), ["fail"]);
  assertEquals(two.has("fail"), false);
  await assertRejects(() => one.run("fail"), Error, "owner error");
  release();
  stop();
  assertEquals(changes, 2);
});
Deno.test("command metadata is immutable data independent of discovery and cannot bypass invocation ownership", async () => {
  const hub = new CommandHub();
  let predicates = 0, calls = 0;
  const aliases = ["private"];
  const release = hub.register({
    id: "external.private",
    title: "Private action",
    category: "External",
    aliases,
    enabled: () => {
      predicates++;
      return true;
    },
    run: () => {
      calls++;
    },
  });
  aliases.push("caller-change");
  const metadata = hub.metadata("external.private")!;
  hub.contextChanged();
  assertStrictEquals(hub.metadata("external.private"), metadata);
  assertEquals(metadata.title, "Private action");
  assertEquals(metadata.aliases, ["private"]);
  assertEquals(Object.isFrozen(metadata), true);
  assertEquals(Object.isFrozen(metadata.aliases), true);
  assertThrows(() => (metadata.aliases as string[]).push("bypass"), TypeError);
  assertEquals("run" in metadata, false);
  assertEquals("enabled" in metadata, false);
  assertEquals(hub.list().map((row) => row.cmd.id), ["external.private"]);
  assertEquals([predicates > 0, calls], [true, 0]);
  predicates = 0;
  await hub.run("external.private");
  assertEquals([predicates, calls], [1, 1]);
  release();
  assertEquals(hub.metadata("external.private"), undefined);
  await assertRejects(
    () => hub.run("external.private"),
    Error,
    "Unknown command",
  );
  hub.register({
    id: "external.public",
    title: "Public action",
    category: "External",
    run: () => {},
  });
  const listed = hub.list()[0].cmd;
  assertEquals(listed.title, "Public action");
  assertEquals("run" in listed, false);
  assertEquals("enabled" in listed, false);
  assertEquals(Object.isFrozen(listed), true);
});
Deno.test("command discovery preserves descriptors across transcript updates and refreshes bound schemas on registration", () => {
  const hub = new CommandHub();
  let available = false;
  hub.register({
    id: "builtin.action",
    title: "Bound action",
    category: "Bindings",
    action: "session.action",
    run() {},
  });
  const input = {
    id: "session.action",
    title: "Session action",
    category: "Transcript",
    enabled: () => available,
    run() {},
  };
  const release = hub.register({ ...input, kind: "submission" });
  const discovery = hub.discover();
  const before = hub.list();
  assertEquals(before.map((row) => row.enabled), [false, false]);
  available = true;
  hub.contextChanged();
  assertStrictEquals(hub.discover(), discovery);
  const after = hub.list();
  assertEquals(after.map((row) => row.enabled), [true, true]);
  after.forEach((row, index) => assertStrictEquals(row.cmd, before[index].cmd));
  release();
  assertEquals(hub.discover().map((cmd) => cmd.id), ["builtin.action"]);
  assertEquals(hub.metadata("builtin.action")?.kind, "action");
  hub.register({ ...input, arguments: { type: "string" } });
  assertEquals(hub.metadata("builtin.action")?.arguments?.type, "string");
  assertEquals(hub.list().map((row) => row.enabled), [false, false]);
});
