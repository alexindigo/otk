// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OtkDb, promptOutboxMigrations } from "@otk/store";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import { PromptDeliveryOutbox } from "../../../core/features/prompt-outbox.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

test("the enqueue receipt owns the input before the native send and Recall retires that same identity", async () => {
  const db = new OtkDb(await fixture(), [promptOutboxMigrations], {
    busyms: 5000,
  });
  const native = stub({
    prompt: {
      prompt: () => {
        throw new Error("session is not ready");
      },
      abort: () => Promise.resolve(),
    },
  });
  const rpc = new RpcRegistry(native, db);
  const outbox = new PromptDeliveryOutbox(rpc, new IndexStore());
  const sessionID = "tstv1-queued";
  const messageID = "msg_12345678901234567890";
  const parts = [{ kind: "text" as const, text: "not-yet-sent" }];
  try {
    const payload = { sessionID, messageID, mode: "normal", parts };
    const enqueue = rpc.prepare("session.outbox.enqueue", payload);
    assertEquals(await enqueue.run(), { messageID, state: "queued" });
    assertEquals(outbox.frame(sessionID).items.map((item) => item.parts), [
      parts,
    ]);
    assertEquals(
      await rpc.prepare("session.outbox.recall", { sessionID, messageID })
        .run(),
      { recalled: true },
    );
    assertEquals(outbox.frame(sessionID).items, []);
    assertEquals(await enqueue.run(), { messageID, state: "recalled" });
  } finally {
    outbox.close();
    db.close();
  }
});
