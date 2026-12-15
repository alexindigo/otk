// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { entityKey, type InboxBaseline } from "@otk/protocol";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { startNative } from "../support/native-fixture.ts";
import { nativeKind, nativeVersion } from "../support/native.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, withResources } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

Deno.test("parent-received foreground helper outcome retires unseen without opening either transcript", () =>
  withResources("helper delivery cold history", async () => {
    const fake = new FakeLlm(), v2 = nativeKind === "opencode-v2-server";
    fake.queue({
      tool: {
        name: v2 ? "subagent" : "task",
        input: {
          description: "Delivery proof",
          prompt: "Return the proof",
          ...(v2 ? { agent: "explore" } : { subagent_type: "general" }),
        },
      },
    });
    fake.queue({ chunks: ["Helper result received by parent."] });
    fake.queue({ chunks: ["Parent retained the helper result."] });
    const native = await startNative(fake),
      parent = await native.createSession("Delivery parent");
    await native.prompt(parent.id, "Delegate and summarize the result");
    const child = await waitFor(
      async () =>
        (await native.listSessions(20)).find((s) => s.id !== parent.id),
      Boolean,
    );
    assert(child);
    const app = await SidecarTest.start(native, { digest: { idlems: 60000 } }),
      ws = new WsClient(app.url);
    resources().defer("delivery socket", () => ws.close());
    ws.lease({
      directory: native.directory,
      crumbs: [],
      rows: [child.id, parent.id],
    });
    await ws.connect();
    const inbox = async () =>
      (await ws.rpc<InboxBaseline>("inbox.get", {})).inbox;
    const childKey = entityKey("session", child.id);
    const settled = await waitFor(
      inbox,
      (value) =>
        (value.entities?.[childKey]?.terminal ?? 0) > 0 &&
        value.entities?.[childKey]?.counts.unseen === 0,
      30000,
    );
    const entity = settled.entities![childKey];
    assertEquals(entity.state, "none");
    assertEquals(entity.outcome, "succeeded");
    assertEquals(settled.seen[child.id], undefined);
    // The helper's actual outcome history survives acknowledgement.
    assertEquals(
      settled.finishes[child.id],
      entity.terminal,
    );
    assertEquals(
      settled.entities?.[entityKey("session", parent.id)]?.counts.unseen,
      1,
    );
    await app.stop();
  }));

Deno.test({
  name:
    "A committed helper receipt reaches supervision after bootstrap without a viewer",
  ignore: !nativeVersion.startsWith("1."),
  fn: function testLiveNativeDelivery() {
    return withResources("live helper delivery", async () => {
      const fake = new FakeLlm();
      const native = await startNative(fake);
      const marker = await native.createSession("Reader bootstrap marker");
      const parent = await native.createSession("Live delivery parent");
      fake.queue({ chunks: ["Finished before bootstrap"] });
      await native.prompt(marker.id, "Finish the marker");

      const settings = cfg();
      settings.auth.type = "none";
      settings.server.port = 0;
      settings.state.path = join(native.root, "live-delivery-state");
      settings.harness.type = native.kind;
      settings.harness.url = native.url;
      settings.harness.db = native.db;
      settings.digest.idlems = 60_000;
      const app = await start(settings);
      try {
        await waitFor(
          () => app.index.getMetadata(marker.id)?.activity?.terminal,
          Boolean,
        );
        fake.queue({
          tool: {
            name: "task",
            input: {
              description: "Live delivery proof",
              prompt: "Return the proof",
              subagent_type: "general",
            },
          },
        });
        fake.queue({ chunks: ["Helper returned a result."] });
        fake.queue({ chunks: ["Parent received the result."] });
        await native.prompt(parent.id, "Delegate and summarize the result");
        const child = await waitFor(
          async () =>
            (await native.listSessions(20)).find(({ id }) =>
              id !== marker.id && id !== parent.id
            ),
          Boolean,
        );
        assert(child);
        const activity = await waitFor(
          () => app.index.getMetadata(child.id)?.activity,
          (row) => !!row?.delivered,
        );
        assert(activity?.delivered?.receipt);
        assertEquals(activity.outcome, "succeeded");
        assertEquals(activity.delivered.parentID, parent.id);
        assertEquals(activity.delivered.runID, activity.runID);
        assertEquals(activity.delivered.terminal, activity.terminal);
      } finally {
        await app.stop();
      }
    });
  },
});
