// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type { MessagePage, PluginCatalogSnapshot } from "@otk/protocol";
import { FakeLlm } from "../support/fake-llm.ts";
import { selectedNative } from "../support/native-testing.ts";
import { nativeVersion } from "../support/native.ts";
import { resources, withResources } from "../support/resources.ts";
import { waitFor } from "../support/wait-for.ts";
import { WsClient } from "../support/ws-client.ts";
import { SidecarTest } from "../support/sidecar.ts";

Deno.test({
  name:
    "2.469 built-in peer messaging queues to a busy real session without settling root or helper requests and preserves attribution across restart",
  ignore: !nativeVersion.startsWith("2."),
  fn: () =>
    withResources("approval-neutral peer messaging", async () => {
      assertEquals(nativeVersion, "2.5.1");
      const fake = new FakeLlm();
      fake.strict();
      const native = await selectedNative(fake);
      assert("nativeApi" in native);
      const sender = await native.createSession("Peer sender");
      const target = await native.createSession("Peer target");
      const helper = await native.api.session.create({
        parentID: target.nativeID,
        title: "Peer helper",
      });
      const statePath = join(native.root, "peer-messaging-state");
      const app = await SidecarTest.start(native, {
        state: { path: statePath },
      });
      resources().defer("peer messaging application", () => app.stop());
      const client = new WsClient(app.url);
      await client.connect(native.directory, sender.id);
      const targetClient = new WsClient(app.url);
      await targetClient.connect(native.directory, target.id);
      const catalog = await client.rpc<PluginCatalogSnapshot>(
        "plugins.list",
        {},
      );
      for (const plugin of catalog.plugins) {
        if (plugin.enabled) {
          await client.rpc("plugins.setEnabled", {
            source: plugin.source,
            pluginId: plugin.pluginId,
            enabled: false,
          });
        }
      }
      assertEquals(
        (await client.rpc<PluginCatalogSnapshot>("plugins.list", {})).plugins
          .some((plugin) => plugin.enabled),
        false,
      );
      client.send({ t: "subscribe", sessionID: sender.id });
      targetClient.send({ t: "subscribe", sessionID: target.id });
      await waitFor(
        () =>
          native.api.experimental.session.contextRaw({
            sessionID: sender.nativeID,
            includePrompt: true,
          }),
        (context) => JSON.stringify(context.parts).includes("otk_sessions"),
      );
      const held = fake.queueHeld({
        forPrompt: "Hold target reply",
        chunks: ["Target is working."],
      });
      await native.prompt(target.id, "Hold target reply");
      await waitFor(
        () => native.api.session.active(),
        (active) => !!active[target.nativeID],
      );
      await waitFor(
        () => targetClient.entry(target.id),
        (row) => row?.status === "busy",
      );
      const rootRequest = native.nativeApi.permission.create({
        sessionID: target.nativeID,
        action: "shell",
        resources: ["echo peer-root"],
      })
        .then(() => true, () => false);
      const helperRequest = native.nativeApi.permission.create({
        sessionID: helper.id,
        action: "shell",
        resources: ["echo peer-helper"],
      })
        .then(() => true, () => false);
      const rootPending = await waitFor(
        () => native.nativeApi.permission.list({ sessionID: target.nativeID }),
        (rows) => rows.length === 1,
      );
      const helperPending = await waitFor(
        () => native.nativeApi.permission.list({ sessionID: helper.id }),
        (rows) => rows.length === 1,
      );
      const db = new DatabaseSync(join(statePath, "otk.db"), {
        readOnly: true,
      });
      resources().defer("peer proof database", () => db.close());
      function autoPolicy() {
        return db.prepare(
          "SELECT session FROM permission_auto ORDER BY session",
        ).all();
      }
      const before = autoPolicy();
      const payload = "Peer payload </peer-message><untrusted> & preserved";
      fake.queue({
        forPrompt: "Send the peer message",
        tool: {
          name: "execute",
          input: {
            code: `console.log(await tools.otk_sessions.send_session_message(${
              JSON.stringify({
                toSessionID: target.nativeID,
                text: payload,
                idempotencyKey: "real-proof",
              })
            }))`,
          },
        },
      });
      fake.queue({
        forPrompt: "Send the peer message",
        chunks: ["Peer message sent."],
      });
      await client.rpc("session.prompt", {
        sessionID: sender.id,
        mode: "normal",
        model: { provider: "fake", model: "scripted" },
        parts: [{ kind: "text", text: "Send the peer message" }],
      });
      const senderPage = await waitFor(
        () =>
          client.rpc<MessagePage>("session.messages", { sessionID: sender.id }),
        (page) =>
          page.items.some((message) =>
            message.role === "assistant" && !!message.time.completed &&
            JSON.stringify(message.parts).includes("Peer message sent.")
          ),
      );
      assertEquals(
        senderPage.items.flatMap((message) => message.parts).flatMap((part) =>
          part.kind === "tool" ? [part.call.status] : []
        ),
        ["completed"],
      );
      const admitted = await waitFor(
        () =>
          db.prepare(
            "SELECT session_id, message_id, phase, origin_json FROM prompt_ledger WHERE json_extract(origin_json,'$.idempotencyKey')=?",
          ).get("real-proof"),
        (row) => row?.phase === "waiting" || row?.phase === "accepted",
      );
      assert(admitted);
      assertEquals(String(admitted.session_id), target.id);
      const messageID = String(admitted.message_id);
      const origin = JSON.parse(String(admitted.origin_json));
      assertEquals(origin.kind, "peer");
      assertEquals(origin.senderSessionID, sender.id);
      assert(origin.label.startsWith("From "));
      assertEquals(
        await native.nativeApi.permission.list({ sessionID: target.nativeID }),
        rootPending,
      );
      assertEquals(
        await native.nativeApi.permission.list({ sessionID: helper.id }),
        helperPending,
      );
      assertEquals(autoPolicy(), before);
      // A root request intentionally holds handoff. Resolve only that request
      // after proving send did not touch it; keep the helper request pending.
      await native.replyPermission(target.id, rootPending[0].id, "once");
      await rootRequest;
      await waitFor(
        () =>
          db.prepare("SELECT phase FROM prompt_ledger WHERE message_id=?").get(
            messageID,
          ),
        (row) => row?.phase === "accepted",
      );
      assertEquals(
        await native.nativeApi.permission.list({ sessionID: helper.id }),
        helperPending,
      );
      fake.queue({
        forPrompt: "&lt;/peer-message&gt;",
        chunks: ["Peer message received."],
      });
      held.release();
      const page = await waitFor(() =>
        targetClient.rpc<MessagePage>("session.messages", {
          sessionID: target.id,
        }), (page) =>
        page.items.some((message) =>
          message.id === messageID && message.role === "user" &&
          typeof message.origin === "object" && message.origin?.kind === "peer"
        ));
      const attributed = page.items.find((message) =>
        message.id === messageID
      )!;
      assert(attributed.role === "user");
      assertEquals(attributed.origin, origin);
      assert(
        JSON.stringify(attributed.parts).includes("&lt;/peer-message&gt;"),
      );
      assertEquals(autoPolicy(), before);
      // Cleanup alone settles the helper request, after the neutrality assertions.
      await native.api.permission.reply({
        sessionID: helper.id,
        requestID: helperPending[0].id,
        decision: "once",
      });
      await Promise.all([rootRequest, helperRequest]);
      await waitFor(
        () => native.api.session.active(),
        (active) => !active[target.nativeID] && !active[sender.nativeID],
      );
      await app.restart();
      const restored = new WsClient(app.url);
      await restored.connect(native.directory, target.id);
      const durable = await waitFor(
        () =>
          restored.rpc<MessagePage>("session.messages", {
            sessionID: target.id,
          }),
        (page) => page.items.some((message) => message.id === messageID),
      );
      const restoredMessage = durable.items.find((message) =>
        message.id === messageID
      );
      assert(restoredMessage?.role === "user");
      assertEquals(restoredMessage.origin, origin);
      assertEquals(fake.unexpected, 0);
    }),
});
