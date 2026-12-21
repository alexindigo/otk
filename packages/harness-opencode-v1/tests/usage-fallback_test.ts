// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import { cfg } from "../../../tests/support/config.ts";
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { registration } from "../registration.ts";

test("the main V1 usage capability reads native facts without a private worker call", async function testUsageFallback() {
  const root = await tempDir("native-usage-fallback-");
  const settings = cfg();
  settings.harness.db = join(root, "opencode.db");
  const native = new DatabaseSync(settings.harness.db);
  try {
    native.exec(`
      CREATE TABLE session(id TEXT, directory TEXT, time_updated INTEGER);
      CREATE TABLE message(id TEXT, session_id TEXT, data TEXT);
      CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, data TEXT);
    `);
    native.prepare("INSERT INTO message VALUES (?, ?, ?)").run(
      "reply",
      "session",
      JSON.stringify({
        role: "assistant",
        parentID: "turn",
        providerID: "fake",
        modelID: "scripted",
        cost: 0.25,
        time: { created: 10, completed: 20 },
      }),
    );
  } finally {
    native.close();
  }
  const bridge = new DigestBridge({
    provider: "opencode-v1",
    statePath: join(root, "unused-digest"),
    policy: settings.digest,
    publish() {},
  });
  bridge.detail = function privateUsage() {
    return Promise.reject(new Error("Usage reentered the private worker"));
  };
  const { contract } = hostedRegistration(
    registration(settings, function unexpectedNativeRequest() {
      return Promise.reject(new Error("Usage did not use native SQL fallback"));
    }),
    settings.messages,
    undefined,
    undefined,
    bridge,
  );
  const call = { signal: new AbortController().signal };
  try {
    const result = await contract.capabilities!.usage!.get!({
      id: "opcv1-session" as SessionID,
      turnID: "turn",
    }, call);
    assertEquals(
      result.calls.map(({ id, model, cost, time }) => ({
        id,
        model,
        cost,
        time,
      })),
      [{
        id: "reply",
        model: { provider: "fake", model: "scripted" },
        cost: 0.25,
        time: { start: 10, end: 20 },
      }],
    );
  } finally {
    await contract.stop({ intent: "detach" }, call);
  }
});
