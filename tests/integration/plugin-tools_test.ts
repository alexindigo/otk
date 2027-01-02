// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type {
  MessagePage,
  PluginCatalogSnapshot,
  TaskRecord,
} from "@otk/protocol";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  selectedNative,
  useNativeDiscovery,
} from "../support/native-testing.ts";
import { nativeVersion } from "../support/native.ts";
import { resources, withResources } from "../support/resources.ts";
import { waitFor } from "../support/wait-for.ts";
import { WsClient } from "../support/ws-client.ts";

Deno.test({
  name:
    "plugin tools and skills attach to a real V2 session, persist task/project data, push invalidations and detach on disable",
  ignore: !nativeVersion.startsWith("2."),
  fn: () =>
    withResources("plugin tools and skills", async () => {
      assertEquals(nativeVersion, "2.5.1");
      const fake = new FakeLlm();
      fake.strict();
      const native = await selectedNative(fake);
      assert("nativeApi" in native);
      const api = native.api;
      await useNativeDiscovery(native);
      const session = await native.createSession("Plugin tool proof");
      const settings = cfg();
      settings.auth.type = "none";
      settings.server.port = 0;
      settings.state.path = join(native.root, "plugin-tools-state");
      settings.harness.type = native.kind;
      settings.harness.url = native.url;
      settings.harness.db = native.db;
      const directory = join(settings.state.path, "plugins/ticketing");
      await Deno.mkdir(join(directory, "skills/ticketing/references"), {
        recursive: true,
      });
      await Deno.writeTextFile(
        join(directory, "manifest.json"),
        JSON.stringify({
          manifestVersion: 1,
          id: "ticketing",
          name: "Ticketing",
          version: "1",
          runtime: { server: "service.js" },
          tools: [{
            name: "ticket_create",
            description: "Create a project ticket",
            inputSchema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
            },
          }],
          skills: [{ name: "ticketing", path: "skills/ticketing" }],
        }),
      );
      await Deno.writeTextFile(
        join(directory, "skills/ticketing/SKILL.md"),
        "---\nname: ticketing\ndescription: Track project tickets with the verified workflow.\n---\nVerified ticketing workflow: create a ticket before implementing its work.",
      );
      await Deno.writeTextFile(
        join(directory, "skills/ticketing/references/status.md"),
        "Ticket status starts open.",
      );
      await Deno.writeTextFile(
        join(directory, "service.js"),
        `
export function activate(ctx) {
  ctx.tools.register("ticket_create", async (args, toolCtx) => {
    if (!toolCtx.sessionID || !toolCtx.taskID || !toolCtx.taskName) throw new Error("Missing session/task identity");
    const ticket = { id: "T-1", title: args.title, context: toolCtx };
    await ctx.data.project(toolCtx.projectKey).set("ticket:T-1", ticket);
    await ctx.data.task(toolCtx.taskID).set("ticket:T-1", ticket);
    return ticket;
  });
}`,
      );
      const app = await start(settings);
      resources().defer("plugin tools application", () => app.stop());
      assert(
        app.backend.core.toolHost,
        "The composed harness exposes agent tool hosting",
      );
      const client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
      await client.connect(native.directory, session.id);
      await waitFor(() => app.index.getMetadata(session.id), Boolean);
      const task = await client.rpc<TaskRecord>("tasks.create", {
        directory: native.directory,
        name: "Ticket workflow",
        sessions: [session.id],
      });
      await client.rpc("plugins.setEnabled", {
        source: "user",
        pluginId: "ticketing",
        enabled: true,
      });
      await waitFor(
        () => client.rpc<PluginCatalogSnapshot>("plugins.list", {}),
        (catalog) =>
          catalog.plugins.some((plugin) =>
            plugin.pluginId === "ticketing" && plugin.status === "ready"
          ),
      );
      async function liveInstructions(
        nativeID = session.nativeID,
      ): Promise<string> {
        const context = await api.experimental.session.contextRaw({
          sessionID: nativeID,
          includePrompt: true,
        });
        return JSON.stringify(
          context.parts.filter((part) =>
            part.slot === "system" || part.slot === "tools"
          ),
        );
      }
      client.send({ t: "subscribe", sessionID: session.id });
      await waitFor(
        () => liveInstructions(),
        (text) =>
          text.includes("Track project tickets with the verified workflow."),
      );
      fake.queue({
        tool: {
          name: "execute",
          input: {
            code:
              'console.log(await tools["otk-ticketing"].read_skill({ name: "ticketing" }))',
          },
        },
      });
      fake.queue({
        tool: {
          name: "execute",
          input: {
            code:
              'console.log(await tools["otk-ticketing"].read_skill({ name: "ticketing", file: "references/status.md" }))',
          },
        },
      });
      fake.queue({
        tool: {
          name: "execute",
          input: {
            code:
              'console.log(await tools["otk-ticketing"].ticket_create({ title: "Ship the plugin API" }))',
          },
        },
      });
      fake.queue({ chunks: ["Ticket workflow complete."] });
      await client.rpc("session.prompt", {
        sessionID: session.id,
        mode: "normal",
        model: { provider: "fake", model: "scripted" },
        parts: [{
          kind: "text",
          text: "Follow the ticketing skill and create a ticket.",
        }],
      });
      const page = await waitFor(
        () =>
          client.rpc<MessagePage>("session.messages", {
            sessionID: session.id,
          }),
        (page) =>
          page.items.some((message) =>
            message.role === "assistant" && !!message.time.completed &&
            JSON.stringify(message.parts).includes("Ticket workflow complete.")
          ),
      );
      assertEquals(
        page.items.flatMap((message) => message.parts).flatMap((part) =>
          part.kind === "tool" ? [part.call.status] : []
        ),
        ["completed", "completed", "completed"],
      );
      const requests = fake.requests.map((request) => JSON.stringify(request));
      assert(
        requests.some((text) =>
          text.includes("Track project tickets with the verified workflow.")
        ),
      );
      assert(
        requests.some((text) => text.includes("Verified ticketing workflow")),
      );
      assert(
        requests.some((text) => text.includes("Ticket status starts open.")),
      );
      const db = new DatabaseSync(join(settings.state.path, "otk.db"), {
        readOnly: true,
      });
      resources().defer("plugin data proof reader", () => db.close());
      function record(scope: string) {
        const row = db.prepare(
          "SELECT value FROM plugin_storage WHERE namespace=? AND key=?",
        )
          .get("otk-plugin:user:ticketing", `data:${scope}:ticket:T-1`);
        return row && JSON.parse(String(row.value)).value;
      }
      const ticket = record(`project:${encodeURIComponent(native.directory)}`);
      assert(ticket);
      assertEquals(ticket.context, {
        sessionID: session.id,
        taskID: task.id,
        taskName: task.name,
        directory: native.directory,
        projectKey: native.directory,
        instanceID: app.index.projectInstance(session.id),
      });
      assertEquals(record(`task:${encodeURIComponent(task.id)}`), ticket);
      await waitFor(
        () =>
          client.frames.filter((frame) =>
            frame.t === "plugins.data" && frame.pluginId === "ticketing"
          ),
        (frames) => frames.length === 2,
      );
      assertEquals(
        client.frames.flatMap((frame) =>
          frame.t === "plugins.data" && frame.pluginId === "ticketing"
            ? [frame.scope]
            : []
        ),
        [
          { kind: "project", projectKey: native.directory },
          { kind: "task", taskID: task.id },
        ],
      );
      await client.rpc("plugins.setEnabled", {
        source: "user",
        pluginId: "ticketing",
        enabled: false,
      });
      const afterDisable = await native.createSession(
        "Disabled plugin catalog proof",
      );
      await waitFor(
        () => liveInstructions(afterDisable.nativeID),
        (text) =>
          !text.includes("Track project tickets with the verified workflow.") &&
          !text.includes("otk-ticketing"),
      );
      fake.queue({ chunks: ["Plugin is no longer available."] });
      await native.prompt(
        afterDisable.id,
        "Confirm the current tool catalog after disabling the plugin.",
      );
      await waitFor(
        () => native.api.session.active(),
        (active) => !active[afterDisable.nativeID],
      );
      const last = fake.requests.at(-1)!;
      const system = (last.messages as { role: string; content: unknown }[])
        .filter(
          (message) => message.role === "system",
        );
      assert(
        !JSON.stringify(system).includes(
          "Track project tickets with the verified workflow.",
        ),
      );
      assert(!JSON.stringify(system).includes("otk-ticketing"));
      assertEquals(fake.unexpected, 0);
    }),
});
