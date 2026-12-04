// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OtkDb, PromptOutbox, promptOutboxMigrations } from "@otk/store";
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

test("Stop returns only the shared unstarted queue, leaving forwarding, uncertain and rejected input alone", async () => {
  const db = new OtkDb(await fixture(), [promptOutboxMigrations], {
    busyms: 5000,
  });
  const native = stub({
    prompt: {
      prompt: () => {
        throw new Error("not dispatched");
      },
      abort: () => Promise.resolve(),
    },
  });
  const rpc = new RpcRegistry(native, db);
  const outbox = new PromptDeliveryOutbox(rpc, new IndexStore());
  const store = new PromptOutbox(db);
  const sessionID = "tstv1-shared";
  const states = [
    "queued",
    "forwarding",
    "uncertain",
    "rejected",
    "needs-consent",
    "queued",
  ] as const;
  const ids = states.map((_, i) => `msg_1234567890123456789${i}`);
  try {
    for (const [i, state] of states.entries()) {
      const messageID = ids[i];
      await rpc.prepare("session.outbox.enqueue", {
        sessionID,
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: state }],
      }).run();
      if (state === "needs-consent") {
        store.requireConsent(sessionID, messageID, "boundary", "Needs consent");
      } else if (state !== "queued") {
        store.change(
          sessionID,
          messageID,
          "queued",
          state,
          undefined,
          "prior outcome",
        );
      }
    }
    outbox.stopPending(sessionID);
    const stopped = () =>
      rpc.prepare("session.outbox.stopped", { sessionID }).run();
    assertEquals(await stopped(), [ids[0], ids[4], ids[5]]);
    const recalled = await rpc.prepare("session.outbox.recall", {
      sessionID,
      messageID: ids[0],
      additional: [ids[4], ids[5]],
    }).run();
    assertEquals(recalled, { recalled: true });
    assertEquals(await stopped(), []);
    assertEquals(
      outbox.frame(sessionID).items.map((
        { messageID, state },
      ) => [messageID, state]),
      states.slice(1, 4).map((state, i) => [ids[i + 1], state]),
    );
  } finally {
    outbox.close();
    db.close();
  }
});
