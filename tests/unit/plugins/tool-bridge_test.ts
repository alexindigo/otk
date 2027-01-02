// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import type {
  HarnessToolAttachment,
  HarnessToolHandle,
  HarnessToolHost,
} from "@otk/harness";
import type {
  PluginEntry,
  PluginInstallation,
} from "../../../core/plugins/catalog.ts";
import { validateManifest } from "../../../core/plugins/manifest.ts";
import {
  pluginToolAdvertisement,
  PluginToolBridge,
  pluginToolResult,
  readPluginSkill,
} from "../../../core/plugins/tool-bridge.ts";
import type { PluginHost, PluginStatus } from "../../../core/plugins/host.ts";
import type { PluginToolContext } from "../../../core/plugins/rpc.ts";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
import { test } from "../../support/resources.ts";
import { babysitterFixture, metadata, parentID } from "./babysitter-fixture.ts";

test("worktree tool context uses the panel project key and preserves task identity", async () => {
  const task = {
    id: "worktree-task",
    name: "Worktree tickets",
    directory: "/repo.worktree",
    order: 0,
    sessions: [parentID],
  };
  const f = await babysitterFixture({
    initial: [metadata({ directory: task.directory })],
    startLedger: false,
  });
  try {
    const identity = new ProjectIdentity(undefined, "host");
    identity.learn([{
      directory: task.directory,
      sessionCount: 1,
      lastActivity: 1,
      authority: "current",
      topology: {
        repoID: "p",
        canonicalRoot: "/repo",
        leafDirectory: "/repo",
      },
    }]);
    f.index.hierarchy.configure(identity, () => [task], () => false);
    f.feature.options.task = (id) => id === task.id ? task : undefined;
    const context = f.feature.toolContext({
      instanceID: "host",
      directory: task.directory,
    }, parentID);
    assertEquals(context, {
      sessionID: parentID,
      taskID: task.id,
      taskName: task.name,
      directory: task.directory,
      projectKey: "/repo",
      instanceID: "host",
    });
  } finally {
    await f.close();
  }
});

function installation(
  source: "builtin" | "user" = "builtin",
  skillsOnly = false,
): PluginInstallation {
  const skill = {
    name: "ticketing",
    path: "skills/ticketing",
    description: "Track tickets",
    files: ["SKILL.md", "refs/fields.md"],
  };
  return {
    source,
    readRoot: "/verified",
    digest: (source === "builtin" ? "a" : "b").repeat(64),
    manifest: validateManifest({
      manifestVersion: 1,
      id: "example",
      name: "Example",
      version: "1",
      ...(skillsOnly ? {} : {
        runtime: { server: "service.js" },
        tools: [{
          name: "create",
          description: "Create",
          inputSchema: { type: "object" },
        }],
      }),
      skills: [{ name: skill.name, path: skill.path }],
    }, "example"),
    skills: [skill],
    assets: new Map([
      [`${skill.path}/SKILL.md`, new TextEncoder().encode("Verified workflow")],
      [
        `${skill.path}/refs/fields.md`,
        new TextEncoder().encode("Verified fields"),
      ],
      ["secret.md", new TextEncoder().encode("Never return this")],
    ]),
  };
}
function entry(value: PluginInstallation): PluginEntry {
  return {
    id: value.manifest.id,
    source: value.source,
    directory: "/source",
    manifest: value.manifest,
    digest: value.digest,
    approvedDigest: value.digest,
    enabled: true,
    paused: false,
    approvalExpired: false,
    overridesBuiltin: false,
  };
}
function fixture(skillsOnly = false) {
  let installed = installation("builtin", skillsOnly);
  let entries = [entry(installed)];
  let status: PluginStatus["status"] = "ready";
  const handles: {
    input: HarnessToolAttachment;
    updates: unknown[];
    closed: number;
    handle: HarnessToolHandle;
  }[] = [];
  const port: HarnessToolHost = {
    attach(input) {
      const row = {
        input,
        updates: [] as unknown[],
        closed: 0,
        handle: undefined! as HarnessToolHandle,
      };
      row.handle = {
        update(next) {
          row.updates.push(next);
        },
        close() {
          row.closed++;
        },
      };
      handles.push(row);
      return row.handle;
    },
  };
  const timers = new Map<number, () => void>();
  const calls: unknown[][] = [];
  const sessions = new Map([
    ["s1", { instanceID: "host", directory: "/repo", toolHost: port }],
    ["s2", { instanceID: "host", directory: "/repo", toolHost: port }],
    ["s3", { instanceID: "container", directory: "/repo", toolHost: port }],
    ["s4", { instanceID: "host", directory: "/other", toolHost: port }],
  ]);
  let sequence = 0,
    result: unknown = { created: true },
    failure: Error | undefined;
  const context = (id?: string): PluginToolContext => ({
    ...(id ? { sessionID: id, taskID: "task-1", taskName: "Tickets" } : {}),
    directory: "/repo",
    projectKey: "/canonical",
    instanceID: "host",
  });
  const request = <T>(
    ...args: Parameters<PluginHost["request"]>
  ): Promise<T> => {
    calls.push(args);
    return failure ? Promise.reject(failure) : Promise.resolve(result as T);
  };
  const bridge = new PluginToolBridge({
    entries: () => entries,
    prepare: () => Promise.resolve(installed),
    host: {
      statuses:
        () => [{ source: installed.source, pluginId: "example", status }],
      request,
    },
    location: (id) => sessions.get(id),
    context: (_location, id) => context(id),
    idleMs: 30,
    clock: {
      now: () => 0,
      setTimeout(fn) {
        const id = ++sequence;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
  });
  function tick(): void {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const fn of callbacks) fn();
  }
  return {
    bridge,
    handles,
    port,
    timers,
    calls,
    sessions,
    context,
    tick,
    entries: () => entries,
    disable() {
      entries = entries.map((row) => ({ ...row, enabled: false }));
    },
    status(next: PluginStatus["status"]) {
      status = next;
    },
    result(next: unknown) {
      result = next;
    },
    failure(next: Error) {
      failure = next;
    },
    override(description?: string) {
      installed = installation("user");
      if (description) installed.skills![0].description = description;
      entries = [{ ...entry(installation()), paused: true }, entry(installed)];
    },
  };
}
Deno.test("tool bridge attaches only on demand per instance/directory and detaches only after final demand goes idle", async () => {
  const f = fixture();
  try {
    await f.bridge.refresh();
    assertEquals(f.handles.length, 0);
    f.bridge.subscriptions("s1", 0);
    await f.bridge.refresh();
    assertEquals(f.handles.length, 0);
    f.bridge.subscriptions("s1", 1);
    f.bridge.subscriptions("s2", 1);
    await f.bridge.refresh();
    assertEquals(f.handles.length, 1);
    assertEquals(f.handles[0].input.serverName, "otk-example");
    f.bridge.observe("s3", true);
    f.bridge.activity("s4");
    await f.bridge.refresh();
    assertEquals(f.handles.length, 3);
    f.bridge.subscriptions("s1", 0);
    await f.bridge.refresh();
    f.tick();
    assertEquals(f.handles[0].closed, 0); // s2 still subscribed.
    assertEquals(f.handles[2].closed, 1); // Prompt-only location expires.
    f.bridge.subscriptions("s2", 0);
    await f.bridge.refresh();
    assertEquals(f.handles[0].closed, 0);
    f.tick();
    assertEquals(f.handles[0].closed, 1);
    assertEquals(f.handles[1].closed, 0); // Running in another instance.
    f.bridge.observe("s3", false);
    await f.bridge.refresh();
    f.tick();
    assertEquals(f.handles[1].closed, 1);
  } finally {
    await f.bridge.close();
  }
});
Deno.test("changed skill instructions replace the connection so native initialize sees the new metadata", async () => {
  const f = fixture();
  try {
    f.bridge.subscriptions("s1", 1);
    await f.bridge.refresh();
    f.override("Use the updated workflow");
    await f.bridge.refresh();
    assertEquals(f.handles.length, 2);
    assertEquals(f.handles[0].closed, 1);
    assert(
      f.handles[1].input.instructions?.includes("Use the updated workflow"),
    );
    assertEquals(f.handles[1].input.serverName, f.handles[0].input.serverName);
  } finally {
    await f.bridge.close();
  }
});
Deno.test("one plugin failing source preparation does not block sibling tools", async () => {
  const f = fixture();
  const good = installation();
  const bad = {
    ...entry(good),
    id: "broken",
    manifest: { ...good.manifest, id: "broken" },
  };
  f.entries().unshift(bad);
  f.bridge.options.prepare = (entry) =>
    entry.id === "broken"
      ? Promise.reject(new Error("Source changed"))
      : Promise.resolve(good);
  try {
    f.bridge.subscriptions("s1", 1);
    await f.bridge.refresh();
    assertEquals(f.handles.length, 1);
    assertEquals(f.handles[0].input.serverName, "otk-example");
  } finally {
    await f.bridge.close();
  }
});
Deno.test("tool bridge carries trusted toolCtx and keeps attachments across Worker recovery", async () => {
  const f = fixture();
  try {
    f.bridge.subscriptions("s1", 1);
    await f.bridge.refresh();
    const row = f.handles[0], signal = new AbortController().signal;
    const call = (name = "create", id: string | undefined = "s1") =>
      row.input.call(name, { title: "Test" }, {
        sessionID: id,
        directory: "/repo",
      }, signal);
    assertEquals(await call(), pluginToolResult({ created: true }));
    assertEquals(f.calls[0].slice(0, 5), [
      "builtin",
      "example",
      "tool",
      "create",
      { args: { title: "Test" }, context: f.context("s1") },
    ]);
    assertEquals((f.calls[0][5] as { timeoutMs: number }).timeoutMs, 600_000);
    for (const state of ["starting", "degraded"] as const) {
      f.status(state);
      await f.bridge.refresh();
      assertEquals(await call(), {
        content: [{
          type: "text",
          text: "Plugin is restarting; retry shortly.",
        }],
        isError: true,
      });
    }
    f.status("ready");
    assertEquals((await call()).isError, undefined);
    assertEquals(row.closed, 0);
    assertEquals(f.handles.length, 1);
    assertEquals((await call("create", "s3")).isError, true);
    assertEquals((await call("missing")).isError, true);
    f.failure(new Error("Cannot create"));
    assertEquals((await call()).content[0].text, "Cannot create");
    f.disable();
    await f.bridge.refresh();
    assertEquals(row.closed, 1);
    assertEquals((await call()).isError, true);
  } finally {
    await f.bridge.close();
  }
});
Deno.test("skills-only attachment reads captured assets without Worker RPC and rejects escaping paths", async () => {
  const f = fixture(true);
  try {
    f.bridge.activity("s1");
    await f.bridge.refresh();
    const input = f.handles[0].input;
    assert(input.instructions?.includes("- ticketing: Track tickets"));
    assertEquals(input.tools.map((tool) => [tool.name, tool.readOnlyHint]), [[
      "read_skill",
      true,
    ]]);
    for (
      const [file, text] of [[undefined, "Verified workflow"], [
        "refs/fields.md",
        "Verified fields",
      ]]
    ) {
      assertEquals(
        await input.call(
          "read_skill",
          { name: "ticketing", ...(file ? { file } : {}) },
          { directory: "/repo" },
          new AbortController().signal,
        ),
        pluginToolResult(text),
      );
    }
    for (
      const file of [
        "../secret.md",
        "/secret.md",
        "refs/../../secret.md",
        "%2e%2e/secret.md",
        "refs\\fields.md",
        "secret.md",
        "missing.md",
      ]
    ) {
      assertThrows(() =>
        readPluginSkill(installation(), { name: "ticketing", file })
      );
    }
    assertThrows(() => readPluginSkill(installation(), { name: "unknown" }));
    assertEquals(f.calls.length, 0);
  } finally {
    await f.bridge.close();
  }
});
Deno.test("connected with the same tool host preserves attachments and active calls", async () => {
  const f = fixture();
  const reply = Promise.withResolvers<string>();
  f.result(reply.promise);
  try {
    f.bridge.subscriptions("s1", 1);
    await f.bridge.refresh();
    const row = f.handles[0];
    const pending = row.input.call("create", {}, {
      sessionID: "s1",
      directory: "/repo",
    }, new AbortController().signal);
    assertEquals(f.calls.length, 1);
    const { signal } = f.calls[0][5] as { signal: AbortSignal };
    assertEquals(signal.aborted, false);
    f.bridge.connection("host", "connected");
    await f.bridge.refresh();
    assertEquals(f.handles.length, 1);
    assertEquals(row.closed, 0);
    assertEquals(signal.aborted, false);
    reply.resolve("Created across SSE reconnect");
    assertEquals(
      await pending,
      pluginToolResult("Created across SSE reconnect"),
    );
  } finally {
    reply.resolve("cleanup");
    await f.bridge.close();
  }
});
Deno.test("connected with a replaced tool host retires and reattaches only that instance", async () => {
  const f = fixture();
  const attached: HarnessToolAttachment[] = [];
  const replacement: HarnessToolHost = {
    attach(input) {
      attached.push(input);
      return f.port.attach(input);
    },
  };
  try {
    f.bridge.subscriptions("s1", 1);
    f.bridge.observe("s3", true);
    await f.bridge.refresh();
    assertEquals(f.handles.length, 2);
    f.sessions.set("s1", {
      instanceID: "host",
      directory: "/repo",
      toolHost: replacement,
    });
    f.bridge.connection("host", "connected");
    await f.bridge.refresh();
    assertEquals(f.handles[0].closed, 1);
    assertEquals(f.handles[1].closed, 0);
    assertEquals(f.handles.length, 3);
    assertEquals(attached.length, 1);
    assert(attached[0] === f.handles[2].input);
    assertEquals(
      await attached[0].call("create", {}, {
        sessionID: "s1",
        directory: "/repo",
      }, new AbortController().signal),
      pluginToolResult({ created: true }),
    );
  } finally {
    await f.bridge.close();
  }
});
Deno.test("unavailable retires handles and active calls until demanded sessions reconnect", async () => {
  const f = fixture();
  const reply = Promise.withResolvers<string>();
  f.result(reply.promise);
  try {
    f.bridge.subscriptions("s1", 1);
    f.bridge.observe("s3", true);
    await f.bridge.refresh();
    const row = f.handles[0], location = f.sessions.get("s1")!;
    const pending = row.input.call("create", {}, {
      sessionID: "s1",
      directory: "/repo",
    }, new AbortController().signal);
    const { signal } = f.calls[0][5] as { signal: AbortSignal };
    f.sessions.delete("s1");
    f.bridge.connection("host", "unavailable");
    assertEquals(row.closed, 1);
    assertEquals(signal.aborted, true);
    reply.resolve("Retired result");
    assertEquals((await pending).isError, true);
    await f.bridge.refresh();
    assertEquals(f.handles.length, 2);
    assertEquals(f.handles[1].closed, 0);
    f.sessions.set("s1", location);
    f.bridge.connection("host", "connected");
    await f.bridge.refresh();
    assertEquals(f.handles.length, 3);
    assertEquals(f.handles[2].closed, 0);
    assertEquals(
      await f.handles[2].input.call("create", {}, {
        sessionID: "s1",
        directory: "/repo",
      }, new AbortController().signal),
      pluginToolResult("Retired result"),
    );
  } finally {
    reply.resolve("cleanup");
    await f.bridge.close();
  }
});
Deno.test("user override updates the same attachment, unavailable reconnect reattaches, and close cancels idle lifetimes", async () => {
  const f = fixture();
  f.bridge.subscriptions("s1", 1);
  await f.bridge.refresh();
  f.override();
  await f.bridge.refresh();
  assertEquals(f.handles.length, 1);
  assertEquals(f.handles[0].updates.length, 1);
  await f.handles[0].input.call("create", {}, {
    sessionID: "s1",
    directory: "/repo",
  }, new AbortController().signal);
  assertEquals(f.calls[0][0], "user");
  f.bridge.connection("host", "unavailable");
  f.bridge.connection("host", "connected");
  await f.bridge.refresh();
  assertEquals(f.handles[0].closed, 1);
  assertEquals(f.handles.length, 2);
  await f.bridge.close();
  assertEquals(f.handles[1].closed, 1);
  assertEquals(f.timers.size, 0);
  f.bridge.activity("s1");
  await f.bridge.refresh();
  assertEquals(f.handles.length, 2);
});
Deno.test("tool output formatting preserves MCP results, strings and JSON, and does not duplicate declared read_skill", () => {
  assertEquals(pluginToolResult("text"), {
    content: [{ type: "text", text: "text" }],
  });
  assertEquals(pluginToolResult(undefined), {
    content: [{ type: "text", text: "null" }],
  });
  const content = {
    content: [{ type: "text" as const, text: "Problem" }],
    isError: true,
  };
  assertEquals(pluginToolResult(content), content);
  assertThrows(() =>
    pluginToolResult({ content: [{ type: "image", data: "x" }] })
  );
  const installed = installation();
  installed.manifest.tools!.push({
    name: "read_skill",
    description: "Custom reader",
    inputSchema: { type: "object" },
  });
  assertEquals(
    pluginToolAdvertisement(installed).tools.filter((tool) =>
      tool.name === "read_skill"
    ).length,
    1,
  );
});
