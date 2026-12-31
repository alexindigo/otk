// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { OtkDb, type StoreWrite } from "../db.ts";
import {
  type PluginEffect,
  pluginPolicyMigrations,
  PluginPolicyStore,
} from "../features/plugin-policy.ts";
import {
  pluginStorageMigrations,
  PluginStore,
} from "../features/plugin-storage.ts";

test("plugin policy, control baseline, effects and KV commit together with revision fencing", async () => {
  const root = await tempDir("plugin-policy-");
  let db = new OtkDb(root, [pluginPolicyMigrations, pluginStorageMigrations], {
    busyms: 1000,
  });
  try {
    const policy = new PluginPolicyStore(db), kv = new PluginStore(db);
    const input = {
      source: "builtin" as const,
      pluginId: "example",
      enabled: true,
      updatedAt: 1,
    };
    const control = {
      ...input,
      controlId: "watch",
      sessionID: "s1",
      baselineTerminal: 7,
    };
    const effect: PluginEffect = {
      ...control,
      occurrenceKey: "7",
      messageID: "msg_1",
      state: "admitted",
      proposedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    let expired: StoreWrite | undefined;
    db.write((tx) => {
      expired = tx;
      assertEquals(policy.setPolicy(input, tx).revision, 1);
      assertEquals(policy.setControl(control, 0, tx)?.baselineTerminal, 7);
      assertEquals(policy.recordEffect(effect, tx).messageID, "msg_1");
      assertEquals(
        kv.setSessionRecordInTx(
          "otk-plugin:builtin:example",
          "s1",
          '{"a":1}',
          0,
          tx,
        ),
        { ok: true, revision: 1 },
      );
    });
    assertThrows(() =>
      kv.getInTx("otk-plugin:builtin:example", "session:s1:record", expired!)
    );
    db.write((tx) => {
      assertEquals(
        policy.setPolicy({ ...input, enabled: false }, tx).revision,
        2,
      );
      assertEquals(policy.setControl(control, 0, tx), undefined);
      assertEquals(
        policy.setControl({ ...control, baselineTerminal: 9 }, 1, tx)?.revision,
        2,
      );
      assertEquals(
        kv.setSessionRecordInTx(
          "otk-plugin:builtin:example",
          "s1",
          "{}",
          0,
          tx,
        ),
        { ok: false, code: "conflict" },
      );
      assertEquals(
        policy.recordEffect({ ...effect, messageID: "msg_other" }, tx)
          .messageID,
        "msg_1",
      );
      assertThrows(() =>
        policy.recordEffect({ ...effect, occurrenceKey: "8" }, tx)
      );
      policy.settleEffect("msg_1", "delivered", 2, tx);
    });
    assertEquals(policy.enabledSessions()[0].baselineTerminal, 9);
    assertEquals(policy.effect("builtin", "example", "s1", "7")?.settledAt, 2);
    assertEquals(policy.policy("user", "example"), undefined);
    assertThrows(
      () =>
        kv.scopeInstance({
          id: "a",
          pluginNamespace: "otk-plugin:user:example",
        }),
      TypeError,
    );
    assertThrows(() =>
      db.write((tx) => {
        kv.setInTx("otk-plugin:builtin:example", "session:s1:extra", "one", tx);
        policy.setPolicy({ ...input, enabled: true }, tx);
        throw new Error("rollback");
      })
    );
    assertEquals(
      kv.scope("otk-plugin:builtin:example").get("session:s1:extra"),
      undefined,
    );
    assertEquals(policy.policy("builtin", "example")?.enabled, false);
    db.write((tx) => {
      kv.setInTx("otk-plugin:builtin:example", "session:s1:extra", "x", tx);
      kv.setInTx("otk-plugin:builtin:example", "session:s10:extra", "keep", tx);
      kv.setInTx(
        "otk-plugin:user:example",
        "session:s1:record",
        "isolated",
        tx,
      );
      kv.deleteInTx("otk-plugin:builtin:example", "session:s1:extra", tx);
      assertEquals(
        kv.getInTx("otk-plugin:builtin:example", "session:s1:extra", tx),
        undefined,
      );
      kv.deletePrefixInTx("otk-plugin:builtin:example", "session:s1:", tx);
      policy.deleteSession("s1", tx);
    });
    assertEquals(policy.enabledSessions(), []);
    assertEquals(
      kv.scope("otk-plugin:builtin:example").get("session:s10:extra"),
      "keep",
    );
    assertEquals(
      kv.scope("otk-plugin:user:example").get("session:s1:record"),
      "isolated",
    );
    await db.close();
    db = new OtkDb(root, [pluginPolicyMigrations, pluginStorageMigrations], {
      busyms: 1000,
    });
    assertEquals(
      new PluginPolicyStore(db).effect("builtin", "example", "s1", "7")?.state,
      "delivered",
    );
  } finally {
    await db.close();
  }
});

test("plugin session records reject invalid JSON, oversized values and malformed revisions", async () => {
  const root = await tempDir("plugin-cas-");
  const db = new OtkDb(root, [pluginStorageMigrations], { busyms: 1000 });
  try {
    const kv = new PluginStore(db);
    db.write((tx) => {
      assertThrows(
        () => kv.setSessionRecordInTx("n", "s", "{", 0, tx),
        SyntaxError,
      );
      assertThrows(
        () =>
          kv.setSessionRecordInTx(
            "n",
            "s",
            JSON.stringify("x".repeat(16 * 1024)),
            0,
            tx,
          ),
        TypeError,
      );
      kv.setInTx("n", "session:s:record", '{"revision":-1}', tx);
      assertThrows(
        () => kv.setSessionRecordInTx("n", "s", "{}", 0, tx),
        TypeError,
      );
      kv.deletePrefixInTx("n", "", tx);
      assertEquals(kv.getInTx("n", "session:s:record", tx), undefined);
    });
  } finally {
    await db.close();
  }
});
