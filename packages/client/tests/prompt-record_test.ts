// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { emptyDraft } from "../drafts.ts";
import {
  createPromptRecords,
  type LocalPromptRecord,
  type PromptRecord,
} from "../prompt-record.ts";

Deno.test("the first edit allocates the ID and later edits use it; Send cannot restore a separate draft", () => {
  const owner = createPromptRecords({ save() {}, publish() {} });
  const { session, content } = draft("ignored", "f");
  owner.updateDraft(session, content, true);
  const id = owner.draft(session)!.messageID;
  owner.updateDraft(session, { ...content, input: "first" }, true);
  assertEquals(owner.draft(session)?.messageID, id);
  owner.send(id);
  assertEquals(owner.draft(session), undefined);
  assertEquals(
    owner.snapshot().map(({ messageID, phase }) => [messageID, phase]),
    [[id, "sending"]],
  );
});

Deno.test("a held attachment read leaves Sending durable; its failure settles the same ID without dispatch", async () => {
  let saved: readonly PromptRecord[] = [];
  const owner = createPromptRecords({
    save(rows) {
      saved = rows;
    },
    publish() {},
  });
  const record = draft("held", "with an attachment");
  owner.restore([record]);
  const attachment = Promise.withResolvers<void>();
  let queued = 0;
  const send = owner.submit("held", async () => {
    await attachment.promise.catch(() => {
      throw new Error("Attachment unavailable");
    });
    queued++;
    return true;
  });
  assertEquals(saved.map(({ phase }) => phase), ["sending"]);
  assertEquals(owner.draft(record.session), undefined);
  assertEquals(
    owner.bubbles(record.session).map((
      { messageID, phase },
    ) => [messageID, phase]),
    [["held", "sending"]],
  );
  attachment.reject(new Error("missing source"));
  await assertRejects(() => send, Error, "Attachment unavailable");
  assertEquals(queued, 0);
  assertEquals(owner.get("held"), {
    ...record,
    phase: "not-sent",
    reason: "Attachment unavailable",
  });
  assertEquals(owner.edit("held"), "held");
  assertEquals(owner.draft(record.session), record);
});

const draft = (messageID: string, input: string): LocalPromptRecord => ({
  messageID,
  session: "local/opcv1-test",
  phase: "draft",
  content: { ...emptyDraft(), input },
});

Deno.test("Recall persists recalling before requesting removal, then moves to draft on confirmation", async () => {
  const steps: string[] = [];
  const owner = createPromptRecords({
    save(rows) {
      steps.push(rows[0]?.phase ?? "gone");
    },
    publish() {
      steps.push("publish");
    },
  });
  const record = draft("a", "Recall me");
  const removal = Promise.withResolvers<"removed">();
  const work = owner.recall([record], () => {
    steps.push("remove");
    assertEquals(owner.draft(record.session), undefined);
    assertEquals(owner.bubbles(record.session).map(({ phase }) => phase), [
      "recalling",
    ]);
    return removal.promise;
  });
  assertEquals(steps, ["recalling", "publish", "remove"]);
  removal.resolve("removed");
  await work;
  assertEquals(owner.draft(record.session), record);
  assertEquals(owner.bubbles(record.session), []);
  assertEquals(steps, ["recalling", "publish", "remove", "draft", "publish"]);
});

Deno.test("Recall never asks for removal if its local write failed", async () => {
  const owner = createPromptRecords({
    save() {
      throw new Error("quota");
    },
    publish() {},
  });
  let requested = false;
  await assertRejects(
    () =>
      owner.recall([draft("a", "Recall me")], () => {
        requested = true;
        return Promise.resolve("removed");
      }),
    Error,
    "quota",
  );
  assertEquals(requested, false);
  assertEquals(owner.get("a"), undefined);
});

Deno.test("Recall refused after native forwarding drops the pending edit, not the open draft", async () => {
  const owner = createPromptRecords({ save() {}, publish() {} });
  const open = draft("existing", "Keep typing");
  owner.restore([open]);
  await owner.recall(
    [draft("a", "Native owns this")],
    () => Promise.resolve("forwarded"),
  );
  assertEquals(owner.get("a"), undefined);
  assertEquals(owner.draft(open.session), open);
});

for (const status of ["removed", "queued", "forwarded"] as const) {
  Deno.test(`Reload of recalling with server status ${status}`, async () => {
    const owner = createPromptRecords({ save() {}, publish() {} });
    const record = draft("a", "Return to draft only if removed");
    owner.restore([{ ...record, phase: "recalling" }]);
    const lookedUp = Promise.withResolvers<typeof status>();
    let removals = 0;
    const work = owner.resumeRecall("a", () => lookedUp.promise, () => {
      removals++;
      return Promise.resolve("removed");
    });
    assertEquals(owner.draft(record.session), undefined);
    lookedUp.resolve(status);
    await work;
    assertEquals(removals, status === "queued" ? 1 : 0);
    assertEquals(owner.get("a"), status === "forwarded" ? undefined : record);
  });
}

Deno.test("D116 persists Sending synchronously before publishing the bubble, or leaves the draft alone", () => {
  const order: string[] = [];
  let reject = true;
  const owner = createPromptRecords({
    save(rows) {
      order.push(rows[0].phase);
      assertEquals(owner.draft("local/opcv1-test")?.content.input, "input");
      if (reject) throw new Error("no space");
    },
    publish: () => order.push("published"),
  });
  owner.restore([draft("a", "input")]);
  order.length = 0;
  assertThrows(() => owner.send("a"), Error, "no space");
  assertEquals(owner.draft("local/opcv1-test")?.messageID, "a");
  assertEquals(owner.bubbles("local/opcv1-test"), []);
  reject = false;
  assertEquals(owner.send("a"), true);
  assertEquals(owner.draft("local/opcv1-test"), undefined);
  assertEquals(
    owner.bubbles("local/opcv1-test").map((
      { messageID, phase },
    ) => [messageID, phase]),
    [["a", "sending"]],
  );
  assertEquals(order, ["sending", "sending", "published"]);
});

Deno.test("D117 reload asks the server before D116 publishes Not sent; Edit moves the same ID", async () => {
  const owner = createPromptRecords({ save() {}, publish() {} });
  owner.restore([{ ...draft("a", "input"), phase: "sending" }]);
  const pending = Promise.withResolvers<boolean>();
  const reconciliation = owner.reconcile("a", (row) => {
    assertEquals(row.messageID, "a");
    return pending.promise;
  });
  assertEquals(owner.bubbles("local/opcv1-test")[0]?.phase, "sending");
  pending.resolve(false);
  await reconciliation;
  assertEquals(owner.bubbles("local/opcv1-test")[0]?.phase, "not-sent");
  assertEquals(owner.draft("local/opcv1-test"), undefined);
  assertEquals(owner.edit("a"), "a");
  assertEquals(owner.draft("local/opcv1-test")?.messageID, "a");
  assertEquals(owner.bubbles("local/opcv1-test"), []);
});

Deno.test("D117 a proven receipt removes the browser record at the custody boundary", async () => {
  const written: string[][] = [];
  const owner = createPromptRecords({
    save: (rows) => written.push(rows.map(({ messageID }) => messageID)),
    publish() {},
  });
  owner.restore([draft("draft", "unrelated"), {
    ...draft("a", "accepted"),
    phase: "sending",
  }]);
  await owner.reconcile("a", () => Promise.resolve(true));
  assertEquals(owner.get("a"), undefined);
  assertEquals(owner.bubbles("local/opcv1-test"), []);
  assertEquals(written, [["draft"]]);
});

Deno.test("D116/Edit and Stop keep the open ID and leave only body-free absorbed identities", () => {
  const owner = createPromptRecords({ save() {}, publish() {} });
  owner.restore([
    draft("open", "Typed draft"),
    { ...draft("first", "First"), phase: "not-sent" },
    { ...draft("second", "Second"), phase: "rejected" },
    { ...draft("uncertain", "Keep in transcript"), phase: "uncertain" },
  ]);
  assertEquals(owner.edit("uncertain"), undefined);
  assertEquals(owner.edit(["first", "second"]), "open");
  assertEquals(
    owner.draft("local/opcv1-test")?.content.input,
    "Typed draft\n\nFirst\n\nSecond",
  );
  assertEquals(
    owner.bubbles("local/opcv1-test").map(({ messageID }) => messageID),
    ["uncertain"],
  );
  assertEquals(owner.get("first"), {
    messageID: "first",
    session: "local/opcv1-test",
    phase: "merged",
    into: "open",
  });
  assertEquals(owner.get("second"), {
    messageID: "second",
    session: "local/opcv1-test",
    phase: "merged",
    into: "open",
  });
});
