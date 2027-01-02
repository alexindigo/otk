// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type {
  ContentSession,
  HistoryEntry,
  MessagePage,
  PluginCatalogSnapshot,
} from "@otk/protocol";
import { start } from "../../main.ts";
import manifest from "../../plugins/session-babysitter/manifest.json" with {
  type: "json",
};
import type { BabysitRecord } from "../../plugins/session-babysitter/logic.js";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  selectedNative,
  useNativeDiscovery,
} from "../support/native-testing.ts";
import { nativeVersion } from "../support/native.ts";
import { waitFor } from "../support/wait-for.ts";
import { bounded, resources, test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

const pluginId = "session-babysitter";
const text =
  "Are you sure it's time to stop? Should we be working on something instead of completely stopping?";

/** Real stock native service, shipped application/Worker, and public RPCs. */
async function nativeBabysitter(override = false) {
  const fake = new FakeLlm();
  fake.strict();
  const native = await selectedNative(fake);
  await useNativeDiscovery(native);
  const session = await native.createSession("Native babysitter proof");
  const settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(native.root, "babysitter-state");
  settings.harness.type = native.kind;
  settings.harness.url = native.url;
  settings.harness.db = native.db;
  settings.digest.idlems = 60_000;
  if (override) {
    const directory = join(settings.state.path, "plugins", pluginId);
    await Deno.mkdir(directory, { recursive: true });
    await Deno.writeTextFile(
      join(directory, "manifest.json"),
      JSON.stringify(manifest),
    );
    await Deno.writeTextFile(
      join(directory, "service.js"),
      `
export function activate(ctx) {
  ctx.hooks.on("control.changed", async function changed(event) {
    await ctx.sessionData.set(event.sessionID, { userOnly: true });
  });
}`,
    );
  }
  const app = await start(settings);
  resources().defer("real babysitter application", () => app.stop());
  const db = new DatabaseSync(join(settings.state.path, "otk.db"), {
    readOnly: true,
  });
  resources().defer(
    "babysitter read-only receipt connection",
    () => db.close(),
  );
  const url = `http://127.0.0.1:${app.server.addr.port}`;
  let client = new WsClient(url);
  await client.connect(native.directory, session.id);
  await waitFor(() => app.index.getMetadata(session.id), Boolean);
  async function catalog() {
    return await client.rpc<PluginCatalogSnapshot>("plugins.list", {});
  }
  await waitFor(
    catalog,
    (value) =>
      value.plugins.some((p) => p.source === "builtin" && p.status === "ready"),
  );
  function record<T = BabysitRecord>(source = "builtin"): T | undefined {
    const row = db.prepare(
      "SELECT value FROM plugin_storage WHERE namespace=? AND key=?",
    )
      .get(`otk-plugin:${source}:${pluginId}`, `session:${session.id}:record`);
    return row ? JSON.parse(String(row.value)).value as T : undefined;
  }
  function effects() {
    return db.prepare(
      "SELECT message_id, state, occurrence_key FROM plugin_effects WHERE session_id=? ORDER BY created_at, message_id",
    )
      .all(session.id);
  }
  async function page() {
    return await client.rpc<MessagePage>("session.messages", {
      sessionID: session.id,
    });
  }
  function entity() {
    const key = `session:${session.id}`;
    return client.frames.flatMap((frame) => {
      if (frame.t === "inbox.entities" && frame.entities?.[key]) {
        return [frame.entities[key]];
      }
      if (frame.t === "inbox.snapshot" && frame.inbox.entities?.[key]) {
        return [frame.inbox.entities[key]];
      }
      return [];
    }).at(-1);
  }
  async function toggle(on: boolean, source = "builtin") {
    if (on) {
      await waitFor(
        entity,
        (value) => value?.evidence?.settlement?.live === true,
      );
    }
    await client.rpc("plugins.control.set", {
      source,
      pluginId,
      controlId: "babysit",
      sessionID: session.id,
      on,
    });
    if (source === "builtin") {
      await waitFor(record, (record) => record?.controlRevision !== undefined);
    }
  }
  async function turn(input: string, answer: string, agent?: string) {
    fake.queue({ forPrompt: input, chunks: [answer] });
    const receipt = await client.rpc<{ messageID: string }>("session.prompt", {
      sessionID: session.id,
      mode: "normal",
      ...(agent ? { agent } : {}),
      model: { provider: "fake", model: "scripted" },
      parts: [{ kind: "text", text: input }],
    });
    await waitFor(
      page,
      (value) =>
        value.items.some((m) =>
          m.role === "assistant" && !!m.time.completed &&
          JSON.stringify(m.parts).includes(answer)
        ),
    );
    return receipt;
  }
  async function reconnect() {
    await client.close();
    client = new WsClient(url);
    await client.connect(native.directory, session.id);
  }
  return {
    app,
    native,
    fake,
    session,
    record,
    effects,
    page,
    entity,
    toggle,
    turn,
    reconnect,
    catalog,
    client: () => client,
  };
}

test("@composer @attention babysitter preserves native plan selection, attributed ascending identity, reload and quiet-dot state", async () => {
  const f = await nativeBabysitter();
  await f.turn(
    "Establish the non-default agent",
    "Plan selection established.",
    "plan",
  );
  await f.toggle(true);
  assertEquals(f.effects(), []); // Enabling an idle session is not an occurrence.
  const held = f.fake.queueHeld({
    forPrompt: text,
    chunks: ["Babysitter response."],
  });
  try {
    await f.turn("Finish the planned work", "Planned work complete.", "plan");
    await waitFor(f.effects, (rows) => rows[0]?.state === "delivered");
    const messageID = String(f.effects()[0].message_id);
    assertMatch(messageID, /^msg_[a-zA-Z0-9]{20,40}$/);
    const live = await waitFor(
      f.page,
      (page) => page.items.some((m) => m.id === messageID),
    );
    const ping = live.items.find((m) => m.id === messageID)!;
    assert(ping.role === "user");
    assertEquals(ping.origin, {
      kind: "plugin",
      source: "builtin",
      pluginId,
      label: "Session Babysitter",
    });
    if (nativeVersion.startsWith("1.")) {
      assertEquals(ping.agent, "plan");
      assertEquals(ping.model, { provider: "fake", model: "scripted" });
    } else {
      // V2 keeps selection on the native session, not on user-message rows.
      const current = await f.client().rpc<ContentSession>("session.get", {
        sessionID: f.session.id,
      });
      assertEquals(current.selection?.agent, "plan");
    }
    assert(
      JSON.stringify(await f.native.readMessages(f.session.id)).includes(
        messageID,
      ),
    );
    await f.reconnect();
    const restored = (await f.page()).items.find((m) => m.id === messageID);
    assert(restored?.role === "user");
    assertEquals(restored.origin, ping.origin);
    const history = await f.client().rpc<HistoryEntry[]>("history.list", {});
    assert(!history.some((entry) => entry.input === text));
    assert(history.some((entry) => entry.input === "Finish the planned work"));
  } finally {
    held.release();
  }
  await waitFor(f.record, (record) => record?.quietTerminal !== undefined);
  assertEquals(f.effects().length, 1);
  const firstPingAt = f.record()!.ping!.at;
  const second = f.fake.queueHeld({
    forPrompt: text,
    chunks: ["Second babysitter response."],
  });
  try {
    await f.turn(
      "Finish another planned turn",
      "Another turn complete.",
      "plan",
    );
    await waitFor(
      f.effects,
      (rows) => rows.length === 2 && rows[1].state === "delivered",
    );
    assert(f.record()!.ping!.at - firstPingAt < 30 * 60_000);
  } finally {
    second.release();
  }
  await waitFor(f.record, (record) => record?.quietTerminal !== undefined);
  assertEquals(f.fake.unexpected, 0);
});

for (const invalidator of ["off", "abort", "revert", "migration"] as const) {
  test(`@composer @attention babysitter native final POST is fenced by ${invalidator} without losing a later human prompt`, async () => {
    const f = await nativeBabysitter();
    const seed = await f.turn(
      "Establish selection before the race",
      "Selection ready.",
      "plan",
    );
    await f.toggle(true);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const port = f.app.backend.capabilities.prompt!;
    const original = port.prompt.bind(port);
    port.prompt = async function heldAutomation(input, operation) {
      if (
        input.parts.some((part) => part.kind === "text" && part.text === text)
      ) {
        assert(operation);
        return await original(input, {
          ...operation,
          async beforePrompt() {
            entered.resolve();
            await release.promise;
            await operation.beforePrompt?.();
          },
        });
      }
      return await original(input, operation);
    };
    let endMigration: (() => void) | undefined;
    try {
      await f.turn("Reach a live settled stop", "Work ready for automation.");
      await bounded("automation reached native POST boundary", entered.promise);
      if (invalidator === "off") await f.toggle(false);
      else if (invalidator === "abort") {
        await f.client().rpc("session.abort", { sessionID: f.session.id });
      } else if (invalidator === "migration") {
        endMigration = f.app.migrating.begin([f.session.id]);
      } else {
        await f.native.stageRevert(
          f.session.id,
          seed.messageID,
          nativeVersion.startsWith("1."),
        );
        await waitFor(
          () =>
            f.client().rpc<ContentSession>("session.get", {
              sessionID: f.session.id,
            }),
          (session) => !!session.revert,
        );
      }
    } finally {
      release.resolve();
    }
    await waitFor(f.effects, (rows) => rows[0]?.state === "withdrawn");
    assert(
      !JSON.stringify(await f.native.readMessages(f.session.id)).includes(
        String(f.effects()[0].message_id),
      ),
    );
    endMigration?.();
    if (invalidator === "revert") await f.native.restore(f.session.id);
    if (invalidator !== "off") await f.toggle(false);
    await f.turn(
      "A human prompt is still accepted",
      "Human continuation preserved.",
    );
    assertEquals(f.fake.unexpected, 0);
  });
}

test("@composer @attention babysitter user override remains inert until approval and uses a separate native-session namespace", async () => {
  const f = await nativeBabysitter(true);
  const before = await f.catalog();
  assert(before.userPluginsAllowed);
  assertEquals(
    before.plugins.filter((p) => p.pluginId === pluginId).map((
      p,
    ) => [p.source, p.enabled, p.paused]),
    [
      ["builtin", true, false],
      ["user", false, false],
    ],
  );
  await f.turn("Seed override session", "Override selection ready.", "plan");
  await f.toggle(true);
  const builtin = f.record();
  assert(builtin);
  assertEquals(f.record("user"), undefined);
  await f.client().rpc("plugins.setEnabled", {
    source: "user",
    pluginId,
    enabled: true,
  });
  await waitFor(
    f.catalog,
    (c) =>
      c.plugins.some((p) =>
        p.pluginId === pluginId && p.source === "user" && p.status === "ready"
      ) &&
      c.plugins.some((p) =>
        p.pluginId === pluginId && p.source === "builtin" && p.paused
      ),
  );
  await f.toggle(true, "user");
  await waitFor(() => f.record("user"), Boolean);
  assertEquals(f.record<{ userOnly: true }>("user"), { userOnly: true });
  assertEquals(f.record(), builtin);
  await f.client().rpc("plugins.setEnabled", {
    source: "user",
    pluginId,
    enabled: false,
  });
  await waitFor(
    f.catalog,
    (c) =>
      c.plugins.some((p) =>
        p.pluginId === pluginId && p.source === "builtin" &&
        p.status === "ready" && !p.paused
      ),
  );
  assertEquals(f.record(), builtin);
});

if (nativeVersion.startsWith("2.")) {
  test("@composer @attention babysitter V2 background child at a parent stop disqualifies that terminal and shell never consumes quiet", async () => {
    const f = await nativeBabysitter();
    await f.turn("Seed the child-spawn proof", "Selection ready.");
    await f.toggle(true);
    const first = f.fake.queueHeld({
      forPrompt: text,
      chunks: ["First babysitter response."],
    });
    await f.turn("Finish before delegating", "First live turn complete.");
    await waitFor(f.effects, (rows) => rows[0]?.state === "delivered");
    first.release();
    await waitFor(f.record, (record) => record?.quietTerminal !== undefined);
    const previousQuiet = f.record()!.quietTerminal;
    await f.client().rpc("session.shell", {
      sessionID: f.session.id,
      command: "printf babysitter-shell-proof",
    });
    await waitFor(
      f.page,
      (p) => JSON.stringify(p.items).includes("babysitter-shell-proof"),
    );
    assertEquals(f.record()?.quietTerminal, previousQuiet);
    assertEquals(f.effects().length, 1);

    const beforeDelegate =
      f.app.index.getMetadata(f.session.id)?.activity?.terminal ?? 0;
    f.fake.queue({
      forPrompt: "Delegate while a helper stays active",
      tool: {
        name: "subagent",
        input: {
          description: "Babysitter child race",
          agent: "explore",
          background: true,
          prompt: "Hold the babysitter helper",
        },
      },
    });
    const child = f.fake.queueHeld({
      forPrompt: "Hold the babysitter helper",
      chunks: ["Helper finished."],
    });
    f.fake.queue({
      forPrompt: "Delegate while a helper stays active",
      chunks: ["Parent stopped with a live helper."],
    });
    await f.client().rpc("session.prompt", {
      sessionID: f.session.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Delegate while a helper stays active" }],
    });
    try {
      await waitFor(
        f.page,
        (p) =>
          JSON.stringify(p.items).includes(
            "Parent stopped with a live helper.",
          ),
      );
      const metadata = await waitFor(
        () => f.app.index.getMetadata(f.session.id),
        (m) =>
          m?.status === "idle" && (m.activity?.terminal ?? 0) > beforeDelegate,
      );
      const terminal = metadata!.activity!.terminal!;
      await waitFor(
        () =>
          f.app.index.snapshot().entries.some((m) =>
            m.parentID === f.session.id
          ),
        Boolean,
      );
      await waitFor(
        f.entity,
        (value) =>
          value?.terminal === terminal &&
          (value.evidence?.descendants.activeWork ?? 0) > 0,
      );
      assertEquals(f.effects().length, 1);
      // Disallow native's optional helper-notification continuation from being
      // mistaken for a replay of the parent's earlier stop.
      const parent = f.fake.queueHeld({
        chunks: ["The parent handled the helper result.\n\n"],
      });
      const second = f.fake.queueHeld({
        forPrompt: text,
        chunks: ["Post-helper babysitter response."],
      });
      child.release();
      try {
        await waitFor(
          f.page,
          (p) =>
            JSON.stringify(p.items).includes(
              "The parent handled the helper result.",
            ),
        );
        await waitFor(
          f.entity,
          (value) => value?.evidence?.descendants.activeWork === 0,
        );
        assert(
          !f.effects().some((row) =>
            row.occurrence_key === `babysit:${terminal}`
          ),
        );
        parent.release();
        await waitFor(
          f.effects,
          (rows) => rows.length === 2 && rows[1].state === "delivered",
        );
      } finally {
        parent.release();
        second.release();
      }
    } finally {
      child.release();
    }
  });
}
