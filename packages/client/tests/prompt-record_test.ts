// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createDrafts, emptyDraft } from "../drafts.ts";
import { draftAttachmentKey } from "../draft-attachment-db.ts";
import { createReload } from "../reload.ts";
import { createInputGuard } from "../input-guard.ts";
import { createSessionActions } from "../session-actions.ts";
import { createShellNavigation } from "../shell-navigation.ts";
import {
  shellEntry,
  shellFixture,
  shellInfo,
  shellTask,
} from "./shell-fixture.ts";
import {
  canAdoptForRecall,
  cancelableSendingPrompt,
  createPromptRecords,
  type LocalPromptRecord,
  type PromptRecord,
  promptRecordInputs,
  restoredPromptDisposition,
} from "../prompt-record.ts";
import { createPromptReloadReconciliation } from "../prompt-record.ts";

Deno.test("recall adoption accepts only matching sending and not-sent records", async () => {
  const session = "server/sess-1";
  const base: LocalPromptRecord = {
    messageID: "held",
    session,
    phase: "sending",
    content: { ...emptyDraft(), input: "held" },
  };
  assertEquals(canAdoptForRecall(undefined, session), true);
  for (
    const phase of [
      "draft",
      "sending",
      "not-sent",
      "recalling",
      "uncertain",
      "rejected",
    ] as const
  ) {
    const row = { ...base, phase };
    assertEquals(
      canAdoptForRecall(row, session),
      phase === "sending" || phase === "not-sent",
    );
    assertEquals(canAdoptForRecall(row, "other/session"), false);
    assertEquals(cancelableSendingPrompt(row), phase === "sending");
  }
  assertEquals(cancelableSendingPrompt(undefined), false);
  assertEquals(
    cancelableSendingPrompt({ ...base, orphanSource: "old" }),
    false,
  );
  for (const phase of ["sending", "not-sent"] as const) {
    const owner = createPromptRecords({ save() {}, publish() {} });
    owner.restore([{
      ...base,
      phase,
      retainedFrom: "retained",
      legacy: true,
      unattempted: true,
      reason: "old",
    }]);
    const gate = Promise.withResolvers<"removed">();
    const recalling = owner.recall([base], () => gate.promise);
    const adopted = owner.get(base.messageID) as LocalPromptRecord;
    assertEquals(adopted.phase, "recalling");
    assertEquals(adopted.retainedFrom, "retained");
    assertEquals(adopted.legacy, undefined);
    gate.resolve("removed");
    await recalling;
    assertEquals(owner.draft(session)?.content.input, "held");
  }
});

Deno.test("cancelSending merges only local sending records into the open draft", () => {
  const session = "server/sess-1";
  const owner = createPromptRecords({ save() {}, publish() {} });
  const row: LocalPromptRecord = {
    session,
    messageID: "held",
    phase: "sending",
    content: { ...emptyDraft(), input: "held" },
  };
  owner.restore([{
    ...row,
    messageID: "open",
    phase: "draft",
    content: { ...emptyDraft(), input: "newer" },
  }, row]);
  assertEquals(owner.cancelSending("held"), "open");
  assertEquals(owner.draft(session)?.content.input, "newer\n\nheld");
  assertEquals(owner.get("held")?.phase, "merged");
  assertEquals(owner.cancelSending("open"), undefined);
});

Deno.test("sealed Sending retains exact custody when cancellation persistence fails", () => {
  let failSave = false;
  const owner = createPromptRecords({
    save() {
      if (failSave) throw Error("browser quota");
    },
    publish() {},
  });
  const row: LocalPromptRecord = {
    session: "server/sess-1",
    messageID: "held",
    phase: "sending",
    content: { ...emptyDraft(), input: "held" },
    envelope: { sessionID: "sess-1", messageID: "held", mode: "normal" },
  };
  owner.restore([row]);
  failSave = true;
  assertThrows(() => owner.cancelSending("held"), Error, "browser quota");
  assertEquals(owner.get("held"), row);
  assertEquals(owner.pending(), [row]);
  assertEquals(owner.draft(row.session), undefined);
});

Deno.test("recall refuses draft and foreign-session collisions without invoking removal", async () => {
  const owner = createPromptRecords({ save() {}, publish() {} });
  const row: LocalPromptRecord = {
    session: "server/sess-1",
    messageID: "held",
    phase: "draft",
    content: emptyDraft(),
  };
  for (
    const existing of [row, {
      ...row,
      session: "server/other",
      phase: "sending" as const,
    }]
  ) {
    owner.restore([existing]);
    let removed = false;
    await owner.recall([row], () => {
      removed = true;
      return Promise.resolve("removed");
    });
    assertEquals(removed, false);
    assertEquals(owner.get(row.messageID), existing);
  }
});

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

Deno.test("deleted prompt recovery changes one durable partition and refuses stale or occupied moves", () => {
  let denied = true;
  let saved: readonly PromptRecord[] = [];
  const owner = createPromptRecords({
    save(rows) {
      if (denied) throw new Error("quota");
      saved = rows;
    },
    publish() {},
  });
  const row = { ...draft("kept", "not delivered"), phase: "not-sent" } as const;
  const occupied = { ...draft("busy", "leave alone"), session: "local/busy" };
  const pending = { ...row, messageID: "pending", phase: "sending" } as const;
  const initial = [row, occupied, pending];
  owner.restore(initial);
  assertEquals(owner.deletedPrompts(row.session), [row]);
  assertEquals(owner.recoverDeleted(row, occupied.session), false);
  assertEquals(owner.discardDeleted(pending), false);
  const target = "local/new";
  assertThrows(() => owner.recoverDeleted(row, target), Error, "quota");
  assertEquals(owner.snapshot(), initial);

  denied = false;
  assertEquals(owner.recoverDeleted(row, target), true);
  assertEquals(owner.discardDeleted(row), false);
  const moved = owner.draft(target)!;
  assertEquals(moved.messageID, row.messageID);
  assertEquals(moved.content === row.content, true);
  const prior = promptRecordInputs.split(initial);
  const next = promptRecordInputs.split(saved);
  assertEquals([...next.keys()], [...prior.keys()]);
  assertEquals(next.get(occupied.session), prior.get(occupied.session));
  owner.restore(promptRecordInputs.join(next));
  assertEquals(owner.deletedPrompts(row.session), []);
  assertEquals(owner.draft(target), moved);
});

Deno.test("recovered prompt merges with later records in the same partition; discard leaves its neighbors", async () => {
  let saved: readonly PromptRecord[] = [];
  const owner = createPromptRecords({
    save: (rows) => saved = rows,
    publish() {},
  });
  const row = { ...draft("kept", "recover me"), phase: "rejected" } as const;
  const discarded = { ...row, messageID: "discarded" };
  owner.restore([row, discarded]);
  assertEquals(owner.discardDeleted(discarded), true);
  assertEquals(saved, [row]);
  assertEquals(owner.recoverDeleted(row, "local/new"), true);
  await owner.recall(
    [{ ...draft("later", "recalled later"), session: "local/new" }],
    () => Promise.resolve("removed"),
  );
  assertEquals([...promptRecordInputs.split(saved).keys()], [row.session]);
  assertEquals(
    owner.draft("local/new")?.content.input,
    "recover me\n\nrecalled later",
  );
  assertEquals(owner.get("later"), {
    messageID: "later",
    session: "local/new",
    retainedFrom: row.session,
    phase: "merged",
    into: row.messageID,
  });
});

Deno.test("deleted prompt handoff keeps the upload handle across reload and a refused discard", async () => {
  const metadata = new Map<string, string>();
  const blobs = new Map<string, string>();
  const changes: string[] = [];
  let denied = false;
  const storage = {
    get length() {
      return metadata.size;
    },
    key: (i: number) => [...metadata.keys()][i] ?? null,
    getItem: (key: string) => metadata.get(key) ?? null,
    setItem(key: string, value: string) {
      if (denied) throw new Error("quota");
      changes.push(key);
      metadata.set(key, value);
    },
  };
  const db = {
    put(key: string, file: string, bytes: string) {
      blobs.set(draftAttachmentKey(key, file), bytes);
      return Promise.resolve();
    },
    get(key: string, file: string) {
      return Promise.resolve(blobs.get(draftAttachmentKey(key, file)));
    },
    remove(key: string, file: string) {
      blobs.delete(draftAttachmentKey(key, file));
      return Promise.resolve();
    },
    sweep(_keep: ReadonlySet<string>) {
      return Promise.resolve();
    },
  };
  function open() {
    const drafts = createDrafts(undefined, {
      scope: db,
      savePrompts: (rows) => reload.writeInput("prompts", rows),
      unavailable() {},
    });
    const reload = createReload({
      storage,
      files: drafts.reloadFiles,
      navigate() {},
      owners: { drafts, prompts: drafts.promptReload! },
    });
    return { drafts, reload, prompts: drafts.prompts! };
  }
  const p = draft("kept", "with an image");
  const part = {
    kind: "file",
    source: "upload",
    name: "pixel.png",
    mime: "image/png",
    dataBase64: "AAAA",
  } as const;
  p.content.chips.push({ id: "image", label: part.name, part });
  const first = open();
  await first.reload.ready;
  first.prompts.restore([p]);
  first.prompts.send(p.messageID);
  first.prompts.failSend(p.messageID, "rejected");
  const [source] = first.drafts.deletedPrompts(p.session);
  const ref = draftAttachmentKey(p.session, "image");
  assertEquals([...blobs], [[ref, part.dataBase64]]);
  denied = true;
  assertThrows(() => first.prompts.discardDeleted(source), Error, "quota");
  assertEquals([...blobs], [[ref, part.dataBase64]]);
  denied = false;
  changes.length = 0;
  assert(first.prompts.recoverDeleted(source, "local/new"));
  assertEquals(changes.length, 1);
  assertEquals([...blobs], [[ref, part.dataBase64]]);
  const next = open();
  await next.reload.ready;
  assertEquals(next.prompts.snapshot().length, 1);
  assertEquals(next.prompts.draft("local/new")?.messageID, p.messageID);
  assertEquals(next.drafts.current("local/new").chips[0]?.part, part);
  assertEquals(next.drafts.deletedPrompts(p.session), []);
  assert(next.prompts.send(p.messageID));
  assertEquals([...blobs], [[ref, part.dataBase64]]);
  assert(next.prompts.receipt(p.messageID));
  assertEquals([...blobs], []);
});

for (const waiting of [false, true]) {
  Deno.test(`deleted recovery uses ${waiting ? "container" : "direct"} project creation, retaining the source on failure`, async () => {
    const source = {
      ...draft("original", "same prompt"),
      session: "local/tstv1-deleted",
      phase: "not-sent",
    } as const;
    const f = shellFixture({ selected: "tstv1-deleted", created: "tstv1-new" });
    const drafts = createDrafts(undefined, {
      scope: {
        put: () => Promise.resolve(),
        get: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(),
        sweep: () => Promise.resolve(),
      },
      savePrompts() {},
      unavailable() {},
    });
    const actions = createSessionActions(f);
    const navigation = createShellNavigation({
      ...f,
      drafts,
      actions,
      guard: createInputGuard({
        drafts,
        key: actions.key,
        confirm: () => true,
      }),
      confirm: () => true,
      forkReplyTime: String,
      presence: () => ({ focused: true, visible: true }),
      environment: {
        location: { hash: "", pathname: "/", search: "" },
        history: { state: null, pushState() {}, replaceState() {}, go() {} },
        listen: () => () => {},
      },
    });
    const target = { sidecarId: "local", sessionID: "tstv1-deleted" };
    const tombstone = {
      ...shellEntry(target.sessionID),
      deleted: { how: "provider", at: 3 },
    } as const;
    const scope = { kind: "other", id: "other" } as const;
    const desired = {
      mode: "container",
      scope,
      template: "opencode-debian",
    } as const;
    f.resources.projectExecutionTarget = () =>
      waiting
        ? {
          scope,
          setting: { mode: "container", template: desired.template },
          desired,
        }
        : undefined;
    try {
      f.entries("local", [tombstone]);
      navigation.openProject({ sidecarId: "local", directory: "/p" });
      f.session.state.selection = target;
      f.session.state.deleted = tombstone;
      drafts.prompts!.restore([source]);
      f.reply((_id, method) =>
        method === "tasks.createSession"
          ? Promise.reject(new Error("unavailable"))
          : Promise.resolve(null)
      );
      await navigation.recoverDeletedPrompt(target, source);
      assertEquals(drafts.prompts!.get(source.messageID), source);

      const created = shellInfo("tstv1-new");
      f.reply((_id, method) =>
        Promise.resolve(
          method === "tasks.createSession"
            ? { session: created, task: shellTask("new", [created.id]) }
            : null,
        )
      );
      await navigation.recoverDeletedPrompt(target, source);
      assertEquals(drafts.deletedPrompts(source.session), []);
      assertEquals(
        drafts.prompts!.draft(`local/${created.id}`)?.messageID,
        source.messageID,
      );
      const params = waiting
        ? { directory: "/p", waitFor: desired }
        : { directory: "/p" };
      assertEquals(
        f.calls.filter((call) => call[1] === "tasks.createSession"),
        [
          ["local", "tasks.createSession", params],
          ["local", "tasks.createSession", params],
        ],
      );
      assertEquals(
        f.calls.some((call) => call[1] === "session.outbox.enqueue"),
        false,
      );
    } finally {
      navigation.stop();
      actions.dispose();
    }
  });
}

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
  // D136 (addendum 6, rules 2 and 5): absence keeps the Send held for the
  // pump; only a typed refusal ends it as Not sent.
  const pending = Promise.withResolvers<"absent">();
  const reconciliation = owner.reconcile("a", (row) => {
    assertEquals(row.messageID, "a");
    return pending.promise;
  });
  assertEquals(owner.bubbles("local/opcv1-test")[0]?.phase, "sending");
  pending.resolve("absent");
  assertEquals(await reconciliation, "absent");
  assertEquals(owner.bubbles("local/opcv1-test")[0]?.phase, "sending");
  await owner.reconcile(
    "a",
    () => Promise.resolve({ notSent: "OTK refused this message." }),
  );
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

Deno.test("reload: the prompt owner decides custody from the evidence; a deleted session keeps its recovery", () => {
  const record = (phase: LocalPromptRecord["phase"]) =>
    ({
      messageID: "msg_aaaaaaaaaaaaaaaaaaaaaa",
      session: "local/tstv1-s",
      phase,
      content: { input: "kept text" },
    }) as unknown as LocalPromptRecord;
  assertEquals(
    restoredPromptDisposition(record("sending"), { state: "unavailable" }),
    "keep",
  );
  // A removed or unverifiable owner parks; a proven deletion keeps the text
  // in the deleted-session recovery instead.
  assertEquals(
    restoredPromptDisposition(record("sending"), { state: "orphan" }),
    "orphan",
  );
  assertEquals(
    restoredPromptDisposition(record("not-sent"), {
      state: "orphan",
      tombstone: true,
    }),
    "deleted",
  );
  assertEquals(
    restoredPromptDisposition(record("draft"), { state: "current" }),
    "done",
  );
  assertEquals(
    restoredPromptDisposition(record("sending"), { state: "current" }),
    "restore",
  );
});

Deno.test("a draftless send is an unacknowledged intent; an upgraded send never replaces a record", () => {
  const saved: PromptRecord[][] = [];
  const owner = createPromptRecords({
    save: (rows) => saved.push([...rows]),
    publish() {},
  });
  const content = { ...emptyDraft(), input: "/review now" };
  const intent = owner.sendIntent("local/tstv1-s", content);
  assertEquals([intent.phase, intent.session, intent.content], [
    "sending",
    "local/tstv1-s",
    content,
  ]);
  assert(/^msg_/.test(intent.messageID));
  // It is not the composer's draft.
  assertEquals(owner.draft("local/tstv1-s"), undefined);
  assertEquals(owner.receipt(intent.messageID), true);
  assertEquals(owner.get(intent.messageID), undefined);

  const legacy = {
    messageID: "msg_legacylegacylegacyleg",
    session: "local/tstv1-s",
    phase: "not-sent" as const,
    content: { ...emptyDraft(), input: "old send" },
  };
  assertEquals(owner.adopt(legacy), true);
  assertEquals(owner.get(legacy.messageID)?.phase, "sending");
  assertEquals(owner.adopt({ ...legacy, content: emptyDraft() }), false);
  assertEquals(
    (owner.get(legacy.messageID) as LocalPromptRecord).content.input,
    "old send",
  );
});

Deno.test("restoring saved records keeps sends adopted earlier in the same load", () => {
  const owner = createPromptRecords({ save() {}, publish() {} });
  const adopted = {
    messageID: "msg_adoptedadoptedadopted",
    session: "local/tstv1-s",
    phase: "sending" as const,
    content: { ...emptyDraft(), input: "kept" },
  };
  owner.adopt(adopted);
  const saved: LocalPromptRecord = {
    messageID: "msg_savedsavedsavedsavedsa",
    session: "local/tstv1-s",
    phase: "not-sent",
    content: { ...emptyDraft(), input: "saved" },
  };
  owner.restore([saved, { ...adopted, phase: "not-sent" }]);
  assertEquals(
    owner.snapshot().map((row) => [row.messageID, row.phase]),
    [[adopted.messageID, "not-sent"], [saved.messageID, "not-sent"]],
  );
});

// Moved from reload-sends_test.ts (D113): the prompt owner restores itself.
Deno.test("offline prompt custody is visible without reinstating delivery authority", () => {
  const target = { sidecarId: "local", sessionID: "opcv2-ses_test" };
  const queued = "msg_12345678901234567891";
  const row: LocalPromptRecord = {
    messageID: queued,
    session: `${target.sidecarId}/${target.sessionID}`,
    content: { input: "Still held", chips: [], mode: "normal" },
    phase: "sending",
  };
  const projected: string[] = [], restored: string[] = [];
  const owner = createPromptReloadReconciliation({
    snapshot: () => [row],
    current: () => row,
    project: (_target, prompt) => projected.push(prompt.messageID),
    orphan() {
      throw new Error("Unreachable is not deleted");
    },
    restore: (_target, prompt) => restored.push(prompt.messageID),
  });
  owner.read();
  owner.reconcile(() => ({ state: "unavailable" }), target.sidecarId);
  assertEquals(projected, [queued]);
  assertEquals(restored, []);
  owner.reconcile(() => ({ state: "settled" }), target.sidecarId);
  assertEquals(restored, [queued]);
  assertEquals([...owner.records()], []);
});
