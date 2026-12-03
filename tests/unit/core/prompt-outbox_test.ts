// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OtkDb, PromptOutbox, promptOutboxMigrations } from "@otk/store";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import {
  OperationFailure,
  type OutboxStatus,
  type PromptEvidence,
} from "@otk/protocol";
import {
  PromptDeliveryOutbox,
  retainedOutboxRejection,
} from "../../../core/features/prompt-outbox.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

test("D87 borrows only the reason and identity of a retained rejection", () => {
  const record = { messageID: "failure-record" };
  const facts = { reason: "Invalid model", record, details: "Owned by ERR5" };
  assertEquals(
    retainedOutboxRejection(
      new OperationFailure(
        "rejected",
        "native.rejected",
        Error("private"),
        facts,
        "diagnostic",
      ),
    ),
    {
      code: "native.rejected",
      diagnosticID: "diagnostic",
      retry: "none",
      facts: {
        action: "session.prompt",
        reason: "Invalid model",
        record,
        outcome: "rejected",
      },
    },
  );
  assertEquals(
    retainedOutboxRejection(
      new OperationFailure(
        "unknown",
        "native.unknown",
        Error("private"),
        facts,
      ),
    ),
    undefined,
  );
  assertEquals(
    retainedOutboxRejection(
      new OperationFailure(
        "rejected",
        "attachment.missing",
        Error("private"),
        { reason: "Missing" },
      ),
    ),
    undefined,
  );
});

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
  const parts = [{ kind: "text" as const, text: "not-yet-sent" }, {
    kind: "file" as const,
    source: "upload" as const,
    name: "proof.txt",
    mime: "text/plain",
    dataBase64: btoa("Private queued bytes"),
  }];
  try {
    const payload = { sessionID, messageID, mode: "normal", parts };
    const enqueue = rpc.prepare("session.outbox.enqueue", payload);
    assertEquals(await enqueue.run(), { messageID, state: "queued" });
    const [item] = outbox.frame(sessionID).items;
    const status = () =>
      rpc.prepare("session.outbox.status", { sessionID, messageID }).run();
    assertEquals(await status(), { state: "queued", item });
    assertEquals(item.parts, [parts[0], {
      kind: "file",
      source: "queued-upload",
      name: "proof.txt",
      mime: "text/plain",
    }]);
    assertEquals(
      await rpc.prepare("session.outbox.recall", { sessionID, messageID })
        .run(),
      { recalled: true },
    );
    assertEquals(outbox.frame(sessionID).items, []);
    assertEquals((await status() as OutboxStatus)?.item, undefined);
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

test("2.240 Check send retains verified absence for Recall, never offers outbox retry", async () => {
  const db = new OtkDb(await fixture(), [promptOutboxMigrations], {
    busyms: 5000,
  });
  const sessionID = "tstv1-queued", messageID = "msg_12345678901234567890";
  const target = { sessionID, messageID };
  const parts = [{ kind: "text" as const, text: "the retained prompt" }];
  const reads: string[][] = [];
  let evidence: PromptEvidence = { state: "unavailable" }, mutations = 0;
  const native = stub({
    prompt: {
      prompt: () => {
        mutations++;
        throw new Error("Checking cannot send input");
      },
      abort: () => Promise.resolve(),
      checkSubmission: (sessionID, messageID) => {
        reads.push([sessionID, messageID]);
        return Promise.resolve(evidence);
      },
    },
  });
  const rpc = new RpcRegistry(native, db), store = new PromptOutbox(db);
  const outbox = new PromptDeliveryOutbox(rpc, new IndexStore());
  const check = () => rpc.prepare("session.outbox.check", target).run();
  try {
    await rpc.prepare("session.outbox.enqueue", {
      ...target,
      mode: "normal",
      parts,
    }).run();
    store.change(sessionID, messageID, "queued", "uncertain");
    assertEquals(outbox.frame(sessionID).items[0].checkable, true);
    assertEquals(await check(), { state: "unavailable" });
    assertEquals(outbox.frame(sessionID).items[0].state, "uncertain");
    evidence = { state: "unsupported" };
    assertEquals(await check(), evidence);
    assertEquals(outbox.frame(sessionID).items[0].state, "uncertain");
    evidence = { state: "absent" };
    assertEquals(await check(), evidence);
    const [row] = outbox.frame(sessionID).items;
    assertEquals([row.state, row.recoverDraft, row.notConfirmed], [
      "rejected",
      true,
      undefined,
    ]);
    assertEquals(row.parts, parts);
    assertEquals(await check(), evidence);
    assertEquals(reads, [[sessionID, messageID], [sessionID, messageID], [
      sessionID,
      messageID,
    ]]);
    assertEquals(await rpc.prepare("session.outbox.retry", target).run(), {
      queued: false,
    });
    assertEquals(await rpc.prepare("session.outbox.recall", target).run(), {
      recalled: true,
    });
    assertEquals(store.status(sessionID, messageID)?.state, "recalled");
    assertEquals(mutations, 0);
  } finally {
    outbox.close();
    db.close();
  }
});
