// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import * as client from "@otk/client";
import { entityKey, type PromptPart } from "@otk/protocol";
import {
  createPromptRecords,
  type LocalPromptRecord,
} from "../prompt-record.ts";
import { createTranscripts } from "../transcripts.ts";
import { createDrafts, emptyDraft } from "../drafts.ts";
import { createState } from "../state.ts";
import {
  canCancelLocalSending,
  cancellableAdmission,
  createAdmissions,
  recalledVersionOf,
  shouldInterruptAfterRecallFirst,
} from "../session-actions.ts";
import type { LedgerState, OutboxPrompt } from "@otk/protocol";
import {
  shellEntry,
  shellFixture,
  shellInfo,
  shellTask,
} from "./shell-fixture.ts";

/** A shell command, as the composer builds it (addendum 1). */
const shellInput = { kind: "shell", command: "ls" } as const;
/** The ledger's receipt for an enqueued record. */
function ledgerReceipt(params: unknown) {
  return Promise.resolve({
    messageID: (params as { messageID: string }).messageID,
    state: { phase: "admitted" },
  });
}

Deno.test("canCancelLocalSending requires positive local custody and no dispatch", () => {
  const base: LocalPromptRecord = {
    messageID: "held",
    session: "local/selected",
    phase: "sending",
    content: emptyDraft(),
  };
  for (const localUnsent of [false, true]) {
    for (const dispatched of [false, true]) {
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
        assertEquals(
          canCancelLocalSending({ ...base, phase }, localUnsent, dispatched),
          localUnsent && !dispatched && phase === "sending",
        );
      }
      assertEquals(
        canCancelLocalSending(undefined, localUnsent, dispatched),
        false,
      );
      assertEquals(
        canCancelLocalSending(
          { ...base, orphanSource: "old" },
          localUnsent,
          dispatched,
        ),
        false,
      );
    }
  }
  assertEquals(
    canCancelLocalSending(
      {
        ...base,
        envelope: { sessionID: "selected", messageID: "held", mode: "normal" },
      },
      true,
      false,
    ),
    true,
  );
});

Deno.test("recall-first interrupts only when nothing was recalled and work may have started", () => {
  for (const recalledCount of [0, 1]) {
    for (const running of [false, true]) {
      for (const hadServerUnstarted of [false, true]) {
        assertEquals(
          shouldInterruptAfterRecallFirst({
            recalledCount,
            running,
            hadServerUnstarted,
          }),
          recalledCount === 0 && (running || hadServerUnstarted),
        );
      }
    }
  }
});

Deno.test("cancellable admission settles cancellation without waiting for held work and retains normal outcomes", async () => {
  const held = Promise.withResolvers<string>();
  const controller = new AbortController();
  const joined = cancellableAdmission(held.promise, controller.signal);
  controller.abort(new DOMException("cancelled", "AbortError"));
  await assertRejects(() => joined, DOMException, "cancelled");
  held.resolve("late");
  assertEquals(
    await cancellableAdmission(
      Promise.resolve("receipt"),
      new AbortController().signal,
    ),
    "receipt",
  );
  await assertRejects(
    () =>
      cancellableAdmission(
        Promise.reject(Error("failed")),
        new AbortController().signal,
      ),
    Error,
    "failed",
  );
});

Deno.test("explicit Stop releases cancelled admission while its attachment read remains held", async () => {
  const f = shellFixture();
  const actions = client.createSessionActions(f);
  const target = { sidecarId: "local", sessionID: "selected" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.entries("local", [shellEntry("selected")]);
  f.reply(async (_server, method, params) => {
    if (method !== "history.attachments") return null;
    entered.resolve();
    await release.promise;
    return {
      items: (params as { refs: { messageID: string; partID: string }[] }).refs
        .map((ref) => ({
          ref,
          part: {
            kind: "file",
            source: "upload",
            name: "held",
            mime: "text/plain",
            dataBase64: "eA==",
          },
        })),
    };
  });
  try {
    const sent = actions.prompt(
      [{
        kind: "file",
        source: "history",
        name: "held",
        mime: "text/plain",
        size: 1,
        messageID: "m",
        partID: "p",
      }, { kind: "text", text: "keep" }],
      {},
      undefined,
      "queue",
      target,
    );
    await entered.promise;
    await actions.stop(target, "interrupt");
    assertEquals((await sent).kind, "canceled");
    assertEquals(f.prompts.draft("local/selected")?.content.input, "keep");
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(
      f.calls.filter(([, method]) => method === "session.outbox.enqueue"),
      [],
    );
  } finally {
    release.resolve();
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("disposing actions never misclassifies an already-dispatched Send as locally cancelled", async () => {
  const f = shellFixture();
  const actions = client.createSessionActions(f);
  const target = { sidecarId: "local", sessionID: "selected" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.entries("local", [shellEntry("selected")]);
  f.reply(async (_server, method, params) => {
    if (method !== "session.outbox.enqueue") return null;
    entered.resolve();
    await release.promise;
    return ledgerReceipt(params);
  });
  try {
    const sent = actions.prompt(
      [{ kind: "text", text: "on wire" }],
      {},
      undefined,
      "queue",
      target,
    );
    await entered.promise;
    actions.dispose();
    release.resolve();
    assertEquals((await sent).kind, "accepted");
    assertEquals(f.prompts.bubbles("local/selected"), []);
  } finally {
    release.resolve();
    actions.dispose();
    f.resources.stop();
  }
});

function publishStopRun(f: ReturnType<typeof shellFixture>): void {
  const counts = { working: 1, blocked: 0, finished: 0, unseen: 0 };
  f.resources.receive("local", {
    t: "inbox.snapshot",
    generation: "run",
    revision: 0,
    summaryRevision: 0,
    inbox: {
      ...f.resources.inbox("local").state.inbox,
      entities: {
        [entityKey("session", "selected")]: {
          id: "selected",
          kind: "session",
          state: "working",
          previous: "none",
          counts,
          evidence: {
            work: true,
            nativeRun: true,
            permissions: 0,
            questions: 0,
            descendants: { ...counts, working: 0 },
          },
        },
      },
    },
  });
}

for (
  const phase of [
    "none",
    "admitted",
    "waiting",
    "handed",
    "accepted",
    "promoted",
  ] as const
) {
  Deno.test(`recall-first ${phase} preserves running parent unless no prompt can be recalled`, async () => {
    const f = shellFixture();
    const drafts = createDrafts(createState, {
      scope: "stop",
      savePrompts() {},
      unavailable() {},
    });
    const actions = client.createSessionActions({
      ...f,
      prompts: drafts.prompts,
      recallRecords: drafts.recallRecords,
    });
    const target = { sidecarId: "local", sessionID: "selected" };
    const messageID = "msg_12345678901234567890";
    const parts = [{ kind: "text" as const, text: "queued" }];
    f.entries("local", [
      shellEntry("selected"),
      shellEntry("child", "/p", "selected"),
    ]);
    publishStopRun(f);
    f.reply((_server, method) =>
      Promise.resolve(
        method === "session.outbox.input"
          ? { sessionID: target.sessionID, messageID, mode: "normal", parts }
          : method === "session.outbox.recall"
          ? { recalled: phase !== "promoted" }
          : method === "session.outbox.status"
          ? phase === "promoted"
            ? { state: { phase: "started", evidence: "native-promotion" } }
            : {
              state: { phase: "withdrawn", by: "recall" },
              afterRecall: "recall-version",
            }
          : method === "session.outbox.stopped"
          ? []
          : null,
      )
    );
    try {
      if (phase !== "none") {
        const state: LedgerState = phase === "waiting"
          ? { phase, reason: "current-reply" }
          : phase === "handed"
          ? { phase, evidence: "in-flight" }
          : phase === "accepted"
          ? { phase, evidence: "native-inbox" }
          : { phase: "admitted" };
        actions.ledger(target).frame([{
          messageID,
          parts,
          state,
          recallable: true,
          createdAt: 1,
          intent: "queue",
        }]);
      }
      await actions.stop(target, "recall-first");
      const aborted = f.calls.filter(([, method]) =>
        method === "session.abort"
      );
      assertEquals(
        aborted.length,
        phase === "none" || phase === "promoted" ? 1 : 0,
      );
      for (const call of aborted) {
        assertEquals(call[2], { sessionID: "selected", recoverOutbox: true });
      }
      if (phase !== "none" && phase !== "promoted") {
        assertEquals(drafts.current("local/selected").input, "queued");
        assertEquals(actions.working(target), true);
      }
    } finally {
      actions.dispose();
      f.resources.stop();
    }
  });
}

for (const mode of ["interrupt", "recall-first"] as const) {
  Deno.test(`${mode} cancels undispatched local Sending immediately without enqueue`, async () => {
    const f = shellFixture();
    const actions = client.createSessionActions(f);
    const target = { sidecarId: "local", sessionID: "selected" };
    f.entries("local", [shellEntry("selected")]);
    try {
      const sent = actions.prompt(
        [{ kind: "text", text: "held locally" }],
        {},
        undefined,
        "queue",
        target,
      );
      assertEquals(
        f.prompts.bubbles("local/selected").map((row) => row.phase),
        ["sending"],
      );
      await actions.stop(target, mode);
      assertEquals((await sent).kind, "canceled");
      assertEquals(
        f.prompts.draft("local/selected")?.content.input,
        "held locally",
      );
      assertEquals(
        f.calls.filter(([, method]) =>
          method === "session.outbox.enqueue" || method === "session.abort"
        ),
        [],
      );
    } finally {
      actions.dispose();
      f.resources.stop();
    }
  });
}

for (
  const source of [
    "retained retry",
    "sealed foreign",
    "legacy restored",
  ] as const
) {
  Deno.test(`recall-first fences ${source} Sending without restoring a local draft`, async () => {
    const f = shellFixture();
    const drafts = createDrafts(createState, {
      scope: "stop-custody",
      savePrompts() {},
      unavailable() {},
    });
    const actions = client.createSessionActions({
      ...f,
      prompts: drafts.prompts,
      recallRecords: drafts.recallRecords,
    });
    const target = { sidecarId: "local", sessionID: "selected" };
    f.entries("local", [shellEntry("selected")]);
    publishStopRun(f);
    f.reply((_server, method) => {
      if (method === "session.outbox.enqueue") {
        return Promise.reject(Error("lost receipt"));
      }
      return Promise.resolve(method === "session.outbox.stopped" ? [] : null);
    });
    try {
      let messageID = "msg_12345678901234567890";
      if (source === "retained retry") {
        await actions.prompt(
          [{ kind: "text", text: "held" }],
          {},
          undefined,
          "queue",
          target,
        );
        messageID = drafts.prompts!.pending()[0].messageID;
      } else {
        drafts.prompts!.restore([{
          messageID,
          session: "local/selected",
          phase: "sending",
          content: { ...emptyDraft(), input: "held" },
          ...(source === "sealed foreign"
            ? {
              envelope: {
                sessionID: "selected",
                messageID,
                mode: "normal" as const,
              },
            }
            : { legacy: true as const }),
        }]);
        actions.projectRestoredPrompt(
          target,
          drafts.prompts!.get(messageID) as LocalPromptRecord,
        );
      }
      await actions.stop(target, "recall-first");
      assertEquals(drafts.prompts!.get(messageID)?.phase, "sending");
      assertEquals(drafts.prompts!.draft("local/selected"), undefined);
      assertEquals(
        f.calls.filter(([, method]) => method === "session.abort").map((call) =>
          call[2]
        ),
        [{
          sessionID: "selected",
          recoverOutbox: true,
          pendingMessageIDs: [messageID],
        }],
      );
    } finally {
      actions.dispose();
      f.resources.stop();
    }
  });
}

for (const failure of [false, true]) {
  Deno.test(`offline-held local Sending ${failure ? "survives failed cancellation and reconnects" : "still cancels before dispatch"}`, async () => {
    const f = shellFixture();
    let failSave = false;
    const prompts = createPromptRecords({
      save() {
        if (failSave) throw Error("browser quota");
      },
      publish() {},
    });
    f.servers.update((state) => state.list[0].status = "reconnecting");
    const actions = client.createSessionActions({ ...f, prompts });
    const target = { sidecarId: "local", sessionID: "selected" };
    const delivered = Promise.withResolvers<void>();
    f.entries("local", [shellEntry("selected")]);
    f.reply((_server, method, params) => {
      if (method === "session.outbox.enqueue") {
        delivered.resolve();
        return ledgerReceipt(params);
      }
      return Promise.resolve(null);
    });
    try {
      await actions.prompt(
        [{ kind: "text", text: "offline" }],
        {},
        undefined,
        "queue",
        target,
      );
      const row = prompts.pending()[0];
      assertEquals(!!row.envelope, true);
      failSave = failure;
      if (failure) {
        await assertRejects(
          () => actions.stop(target, "recall-first"),
          Error,
          "browser quota",
        );
        assertEquals(prompts.get(row.messageID), row);
        assertEquals(actions.ledger(target).unstarted(), [row.messageID]);
        failSave = false;
        f.servers.update((state) => {
          state.list[0].status = "connected";
          state.list[0].connectionVersion = 2;
        });
        await delivered.promise;
      } else {
        await actions.stop(target, "recall-first");
        assertEquals(prompts.draft("local/selected")?.content.input, "offline");
        assertEquals(
          f.calls.filter(([, method]) => method === "session.outbox.enqueue"),
          [],
        );
      }
    } finally {
      actions.dispose();
      f.resources.stop();
    }
  });
}

Deno.test("failed cancelSending leaves the pre-dispatch admission live and recoverable", async () => {
  const f = shellFixture();
  let failSave = false;
  const prompts = createPromptRecords({
    save() {
      if (failSave) throw Error("browser quota");
    },
    publish() {},
  });
  const actions = client.createSessionActions({ ...f, prompts });
  const target = { sidecarId: "local", sessionID: "selected" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.entries("local", [shellEntry("selected")]);
  f.reply(async (_server, method, params) => {
    if (method === "history.attachments") {
      entered.resolve();
      await release.promise;
      return {
        items: [{
          ref: { messageID: "m", partID: "p" },
          part: {
            kind: "file",
            source: "upload",
            name: "held",
            mime: "text/plain",
            dataBase64: "eA==",
          },
        }],
      };
    }
    return method === "session.outbox.enqueue" ? ledgerReceipt(params) : null;
  });
  try {
    const sent = actions.prompt(
      [{
        kind: "file",
        source: "history",
        name: "held",
        mime: "text/plain",
        size: 1,
        messageID: "m",
        partID: "p",
      }, { kind: "text", text: "keep" }],
      {},
      undefined,
      "queue",
      target,
    );
    await entered.promise;
    const row = prompts.pending()[0];
    failSave = true;
    await assertRejects(() => actions.stop(target), Error, "browser quota");
    assertEquals(prompts.get(row.messageID), row);
    assertEquals(actions.ledger(target).unstarted(), [row.messageID]);
    failSave = false;
    release.resolve();
    assertEquals((await sent).kind, "accepted");
    assertEquals(
      f.calls.filter(([, method]) => method === "session.outbox.enqueue")
        .length,
      1,
    );
    assertEquals(prompts.get(row.messageID), undefined);
  } finally {
    release.resolve();
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("explicit Stop fences already-dispatched admission by exact ID", async () => {
  const f = shellFixture();
  const drafts = createDrafts(createState, {
    scope: "stop-fence",
    savePrompts() {},
    unavailable() {},
  });
  const actions = client.createSessionActions({
    ...f,
    prompts: drafts.prompts,
    recallRecords: drafts.recallRecords,
  });
  const target = { sidecarId: "local", sessionID: "selected" };
  const entered = Promise.withResolvers<OutboxPrompt>();
  const release = Promise.withResolvers<void>();
  f.entries("local", [
    shellEntry("selected"),
    shellEntry("child", "/p", "selected"),
  ]);
  f.reply(async (_server, method, params) => {
    if (method === "session.outbox.enqueue") {
      entered.resolve(params as OutboxPrompt);
      await release.promise;
      return ledgerReceipt(params);
    }
    return method === "session.outbox.stopped" ? [] : null;
  });
  try {
    const sent = actions.prompt(
      [{ kind: "text", text: "on wire" }],
      {},
      undefined,
      "queue",
      target,
    );
    const request = await entered.promise;
    const stopped = actions.stop(target, "interrupt");
    assertEquals(
      f.calls.filter(([, method]) => method === "session.abort").map((call) =>
        call[2]
      ),
      [{
        sessionID: "selected",
        recoverOutbox: true,
        pendingMessageIDs: [request.messageID],
      }],
    );
    release.resolve();
    await sent;
    await stopped;
  } finally {
    release.resolve();
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("mixed promotion during batch Recall preserves successful withdrawals and recalls the remainder", async () => {
  const f = shellFixture();
  const drafts = createDrafts(createState, {
    scope: "partial-recall",
    savePrompts() {},
    unavailable() {},
  });
  const actions = client.createSessionActions({
    ...f,
    prompts: drafts.prompts,
    recallRecords: drafts.recallRecords,
  });
  const target = { sidecarId: "local", sessionID: "selected" };
  const ids = ["first", "promoted", "last"];
  const withdrawn = new Set<string>();
  f.entries("local", [shellEntry("selected")]);
  publishStopRun(f);
  f.reply((_server, method, params) => {
    const p = params as { messageID: string; additional?: string[] };
    if (method === "session.outbox.input") {
      return Promise.resolve({
        sessionID: "selected",
        messageID: p.messageID,
        mode: "normal",
        parts: [{ kind: "text", text: p.messageID }],
      });
    }
    if (method === "session.outbox.recall") {
      if (p.additional) {
        withdrawn.add("first");
        return Promise.resolve({ recalled: false });
      }
      withdrawn.add(p.messageID);
      return Promise.resolve({ recalled: true });
    }
    if (method === "session.outbox.status") {
      return Promise.resolve(
        withdrawn.has(p.messageID)
          ? {
            state: { phase: "withdrawn", by: "recall" },
            afterRecall: `recall-${p.messageID}`,
          }
          : p.messageID === "promoted"
          ? { state: { phase: "started", evidence: "native-promotion" } }
          : {
            state: { phase: "waiting", reason: "current-reply" },
            item: { recallable: true },
          },
      );
    }
    return Promise.resolve(null);
  });
  try {
    actions.ledger(target).frame(ids.map((messageID) => ({
      messageID,
      createdAt: 1,
      intent: "queue",
      parts: [{ kind: "text", text: messageID }],
      state: { phase: "accepted", evidence: "native-inbox" },
      recallable: true,
    })));
    await actions.stop(target, "recall-first");
    assertEquals(drafts.current("local/selected").input, "first\n\nlast");
    assertEquals([...withdrawn], ["first", "last"]);
    assertEquals(
      f.calls.filter(([, method]) => method === "session.abort"),
      [],
    );
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("ledger admission consumes sent choices without removing a newer model or text", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  const key = "local/selected";
  const drafts = createDrafts(createState, {
    scope: "send-selection",
    savePrompts() {},
    unavailable() {},
  });
  const ports = { ...f, drafts, prompts: drafts.prompts };
  const actions = client.createSessionActions(ports);
  f.entries("local", [shellEntry("selected")]);
  const entered = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  f.reply(async (_server, method, params) => {
    if (method !== "session.outbox.enqueue") return null;
    entered.resolve(params);
    await release.promise;
    return ledgerReceipt(params);
  });
  const firstModel = { provider: "fixture", model: "first" };
  const secondModel = { provider: "fixture", model: "second" };
  const sent = drafts.writer(key)({
    ...emptyDraft(),
    input: "First prompt",
    agent: "review",
    model: firstModel,
    variant: undefined,
    slot: "fixture",
  });
  try {
    const result = actions.prompt(
      [{ kind: "text", text: sent.input }],
      {
        agent: sent.agent,
        model: sent.model,
        selectionEdits: ["agent", "model", "variant"],
      },
      drafts.captureSend(key, sent),
      "queue",
      target,
    );
    await entered.promise;
    drafts.writer(key)((current) => ({
      ...current,
      model: secondModel,
      input: "Second prompt",
    }));
    release.resolve();
    assertEquals((await result).kind, "accepted");
    assertEquals(drafts.current(key), {
      ...emptyDraft(),
      model: secondModel,
      input: "Second prompt",
    });
    const reloaded = createDrafts();
    reloaded.restore(drafts.snapshot());
    assertEquals(reloaded.current(key), {
      ...emptyDraft(),
      model: secondModel,
    });
    assertEquals(drafts.prompts?.draft(key)?.content, drafts.current(key));

    const second = drafts.current(key);
    assertEquals(
      (await actions.prompt(
        [{ kind: "text", text: second.input }],
        { model: second.model, selectionEdits: ["model"] },
        drafts.captureSend(key, second),
        "queue",
        target,
      )).kind,
      "accepted",
    );
    reloaded.restore(drafts.snapshot());
    assertEquals(drafts.current(key), emptyDraft());
    assertEquals(reloaded.current(key), emptyDraft());
  } finally {
    release.resolve();
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("Recall of an unedited ledger prompt restores text without arming its selection", async () => {
  const f = shellFixture();
  const drafts = createDrafts(createState, {
    scope: "recall-selection",
    savePrompts() {},
    unavailable() {},
  });
  const ports = {
    ...f,
    prompts: drafts.prompts,
    recallRecords: drafts.recallRecords,
  };
  const target = { sidecarId: "local", sessionID: "selected" };
  const messageID = "msg_12345678901234567890";
  const parts = [{ kind: "text" as const, text: "Recall this text" }];
  f.entries("local", [shellEntry("selected")]);
  f.reply((_server, method) =>
    Promise.resolve(
      method === "session.outbox.input"
        ? {
          sessionID: target.sessionID,
          messageID,
          parts,
          mode: "normal",
          agent: "review",
          model: { provider: "fixture", model: "native" },
          variant: "high",
          selectionEdits: [],
        }
        : method === "session.outbox.recall"
        ? { recalled: true }
        : method === "session.outbox.status"
        ? { state: { phase: "withdrawn" }, afterRecall: "recall-version" }
        : null,
    )
  );
  const actions = client.createSessionActions(ports);
  try {
    const ledger = actions.ledger(target);
    ledger.frame([{
      messageID,
      createdAt: 1,
      intent: "queue",
      parts,
      state: { phase: "admitted" },
      recallable: true,
    }]);
    assertEquals(
      ledger.view(messageID, parts[0].text)?.actions.recall.enabled,
      true,
    );
    const restored = Promise.withResolvers<void>();
    const stop = drafts.subscribe(() => {
      if (drafts.prompts?.draft("local/selected")) restored.resolve();
    });
    try {
      ledger.run(messageID, "recall");
      await restored.promise;
    } finally {
      stop();
    }
    assertEquals(drafts.current("local/selected"), {
      ...emptyDraft(),
      input: parts[0].text,
    });
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("a synchronous prompt write failure prevents enqueue and retains the same draft", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  const content = { ...emptyDraft(), input: "Keep the unsaved text" };
  const key = "local/selected";
  let writes = 0;
  const prompts = createPromptRecords({
    save() {
      writes++;
      throw new DOMException("Blocked", "QuotaExceededError");
    },
    publish() {},
  });
  prompts.updateDraft(key, content, true);
  const original = prompts.draft(key)!;
  f.entries("local", [shellEntry("selected")]);
  const actions = client.createSessionActions({ ...f, prompts });
  try {
    const result = await actions.prompt(
      [{ kind: "text", text: content.input }],
      {},
      {
        draft: content,
        promptID: original.messageID,
      },
      "queue",
      target,
    );
    assertEquals(result.kind, "refused");
    assertEquals(writes, 1);
    assertEquals(prompts.draft(key), original);
    assertEquals(prompts.bubbles(key), []);
    assertEquals(
      f.calls.filter(([, method]) => method === "session.outbox.enqueue"),
      [],
    );
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("D117: Send again follows exact absent status and preserves the original ID", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  const messageID = "msg_12345678901234567890";
  const prompts = createPromptRecords({ save() {}, publish() {} });
  const original = {
    messageID,
    session: "local/selected",
    phase: "sending" as const,
    content: { ...emptyDraft(), input: "Keep this exact prompt" },
  };
  prompts.restore([original]);
  f.entries("local", [shellEntry("selected")]);
  const actions = client.createSessionActions({ ...f, prompts });
  f.reply((_server, method, params) => {
    if (method === "session.outbox.enqueue") {
      assertEquals((params as { messageID: string }).messageID, messageID);
      return Promise.resolve({ messageID, state: { phase: "admitted" } });
    }
    return Promise.resolve(null);
  });
  try {
    const bubble = actions.ledger(target);
    assertEquals(
      bubble.view(messageID, "Keep this exact prompt")?.actions.sendAgain
        .enabled,
      false,
    );
    // D136 (addendum 6, rule 2): exact absence resumes the Send at once
    // under its original ID; nobody has to press Send again.
    await actions.restorePrompt(target, original);
    for (let i = 0; i < 5 && prompts.get(messageID); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assertEquals(
      f.calls.filter((call) => call[1] === "session.outbox.enqueue").length,
      1,
    );
    assertEquals(prompts.get(messageID), undefined);
    assertEquals(
      bubble.view(messageID, "Keep this exact prompt")?.actions.sendAgain
        .enabled === true,
      false,
    );
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("D117: a forwarded status drops browser custody, not the restored projection", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  const messageID = "msg_12345678901234567890";
  const original = {
    messageID,
    session: "local/selected",
    phase: "sending" as const,
    content: { ...emptyDraft(), input: "Already delivered" },
  };
  let saved = [messageID];
  const prompts = createPromptRecords({
    save(rows) {
      saved = rows.map((row) => row.messageID);
    },
    publish() {},
  });
  prompts.restore([original]);
  f.entries("local", [shellEntry("selected")]);
  const transcripts = createTranscripts({
    connection: (id) => f.resources.sidecars.connection(id),
    entry: (server, id) => f.resources.entry(server, id),
  });
  const actions = client.createSessionActions({
    ...f,
    session: { ...f.session, transcripts },
    prompts,
  });
  f.reply((_server, method, params) => {
    assertEquals(method, "session.outbox.status");
    assertEquals(params, { sessionID: target.sessionID, messageID });
    return Promise.resolve({
      state: { phase: "started", evidence: "native-promotion" },
    });
  });
  try {
    await actions.restorePrompt(target, original);
    const projection = transcripts.get(target)!.projection;
    const entry = projection.entry(messageID)?.send;
    assertEquals(entry?.message.id, messageID);
    assertEquals(entry?.phase, "pending");
    assertEquals(
      actions.ledger(target).view(messageID, "Already delivered"),
      undefined,
    );
    assertEquals(saved, []);
    assertEquals(prompts.get(messageID), undefined);
    assertEquals(
      f.calls.filter(([, method]) => method === "session.outbox.enqueue"),
      [],
    );
    projection.reconcile([entry!.message]);
    assertEquals(projection.entry(messageID)?.send?.phase, "committed");
  } finally {
    actions.dispose();
    transcripts.stop();
    f.resources.stop();
  }
});

Deno.test("revert RPC never starts capture; preservation still precedes every shared submission and Compact", async () => {
  const f = shellFixture(), events: string[] = [];
  const actions = client.createSessionActions({
    ...f,
    branchHistory: {
      prepare: () => {
        events.push("save-branch");
        return Promise.resolve();
      },
      beforeCommit: () => {
        events.push("save-draft");
        return Promise.resolve();
      },
      ...{ settled: () => events.push("settle") },
      restored: () => {
        events.push("settle");
      },
    },
  });
  const compactEntered = Promise.withResolvers<void>();
  const compactResponse = Promise.withResolvers<null>();
  f.reply((_server, method, params) => {
    events.push(method);
    if (method === "session.outbox.enqueue") return ledgerReceipt(params);
    if (method === "session.compact") {
      compactEntered.resolve();
      return compactResponse.promise;
    }
    if (method === "tasks.create") {
      return Promise.resolve(shellTask("promoted", ["selected"]));
    }
    if (method === "session.get") return Promise.resolve(shellInfo("selected"));
    return Promise.resolve(
      method === "session.revert"
        ? {
          ...shellInfo("selected"),
          revert: {
            boundaryID: "boundary",
            messageIDs: ["boundary"],
            files: [],
          },
        }
        : null,
    );
  });
  const target = { sidecarId: "local", sessionID: "selected" };
  await actions.revert(target, "boundary");
  assertEquals(events.includes("save-branch"), false);
  assertEquals(events[0], "session.revert");
  events.length = 0;
  const compact = actions.compact(target, { provider: "p", model: "m" });
  await compactEntered.promise;
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assertEquals(events.includes("settle"), false);
  compactResponse.resolve(null);
  await compact;
  assertEquals(events, ["save-draft", "session.compact", "projects.visit"]);
  events.length = 0;
  // A command or shell command keeps the browser's branch preparation.
  assertEquals((await actions.send(target, shellInput)).kind, "accepted");
  assertEquals(
    events.filter((e) =>
      ["save-draft", "session.outbox.enqueue", "settle"].includes(e)
    ),
    ["save-draft", "session.outbox.enqueue"],
  );
  f.resources.stop();
});

Deno.test("failed branch preservation prevents native send and Compact", async () => {
  const f = shellFixture();
  const actions = client.createSessionActions({
    ...f,
    branchHistory: {
      prepare: () => Promise.reject(new Error("storage-full")),
      beforeCommit: () => Promise.reject(new Error("storage-full")),
      restored: () => {},
    },
  });
  const target = { sidecarId: "local", sessionID: "selected" };
  f.reply((_server, method) =>
    Promise.resolve(
      method === "session.revert"
        ? {
          ...shellInfo("selected"),
          revert: {
            boundaryID: "boundary",
            messageIDs: ["boundary"],
            files: [],
          },
        }
        : null,
    )
  );
  await actions.revert(target, "boundary");
  await assertRejects(
    () => actions.compact(target, { provider: "p", model: "m" }),
    Error,
    "storage-full",
  );
  const outcome = await actions.send(target, shellInput);
  assertEquals(outcome.kind, "refused");
  assertEquals(
    f.calls.filter((c) =>
      ["session.compact", "session.outbox.enqueue"].includes(
        String(c[1]),
      )
    ),
    [],
  );
  f.resources.stop();
});

Deno.test("a permanence choice still fences a command or shell send at its captured target (addendum 7)", async () => {
  const f = shellFixture(),
    target = { sidecarId: "local", sessionID: "selected" };
  f.entries("local", [shellEntry("selected")]);
  const entered = Promise.withResolvers<void>(),
    choice = Promise.withResolvers<client.BranchSendPermit>();
  const enqueued: string[] = [];
  f.reply((_id, method, params) => {
    if (method === "session.outbox.enqueue") {
      enqueued.push((params as { sessionID: string }).sessionID);
      return ledgerReceipt(params);
    }
    return Promise.resolve(
      method === "tasks.create" ? shellTask("task", ["selected"]) : null,
    );
  });
  const actions = client.createSessionActions({
    ...f,
    branchHistory: {
      prepare: () => Promise.resolve(),
      restored: () => {},
      beforeCommit: () => Promise.resolve(),
      beforeSend: () => {
        entered.resolve();
        return choice.promise;
      },
    },
  });
  const sending = actions.send(target, shellInput);
  await entered.promise;
  // The record is Sending while the choice is open; nothing is enqueued.
  assertEquals(
    f.prompts.snapshot().map((row) => row.phase),
    ["sending"],
  );
  assertEquals(enqueued, []);
  f.session.state.selection = { sidecarId: "local", sessionID: "other" };
  choice.resolve({ target });
  assertEquals((await sending).kind, "accepted");
  assertEquals(enqueued, ["selected"]);
  actions.dispose();
  f.resources.stop();
});

Deno.test("addendum 7: a parked branch read does not gate ordinary Send or replace its destination", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  f.entries("local", [shellEntry("selected")]);
  const waiting = Promise.withResolvers<client.BranchSendPermit>();
  const decision = Promise.withResolvers<string>();
  let beforeCommit = false;
  const actions = client.createSessionActions({
    ...f,
    revertReady() {
      decision.resolve("client boundary wait");
      return waiting.promise.then(() => {});
    },
    branchHistory: {
      prepare: () => Promise.resolve(),
      restored() {},
      beforeSend: () => waiting.promise,
      beforeCommit() {
        beforeCommit = true;
        return Promise.resolve();
      },
      outboxScope: () => ({ profile: "saved-profile", boundaryID: "staged" }),
    },
  });
  f.reply((_server, method, params) => {
    if (method === "session.get") return waiting.promise;
    if (method === "session.outbox.enqueue") {
      const input = params as {
        messageID: string;
        sessionID: string;
        branchScope?: unknown;
      };
      assertEquals(input.sessionID, "selected");
      assertEquals(input.branchScope, {
        profile: "saved-profile",
        boundaryID: "staged",
      });
      decision.resolve(method);
      return Promise.resolve({
        messageID: input.messageID,
        state: { phase: "admitted" },
      });
    }
    return Promise.resolve(null);
  });
  try {
    const send = actions.prompt([{
      kind: "text",
      text: "No client branch preflight",
    }], {});
    f.session.state.selection = { sidecarId: "local", sessionID: "other" };
    assertEquals(await decision.promise, "session.outbox.enqueue");
    assertEquals((await send).kind, "accepted");
    assertEquals(beforeCommit, false);
  } finally {
    waiting.resolve({ target });
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("a refused Send shows once, on its own record, with no notice or branch read", async () => {
  const f = shellFixture(),
    target = { sidecarId: "local", sessionID: "selected" };
  f.entries("local", [shellEntry("selected")]);
  let attempts = 0;
  const notices: client.Feedback[] = [];
  const actions = client.createSessionActions({
    ...f,
    sendNotice: (_target, _id, feedback) => {
      if (feedback) notices.push(feedback);
    },
    branchHistory: {
      prepare: () => Promise.resolve(),
      beforeCommit: () => Promise.resolve(),
      restored: () => {},
      beforeSend: () =>
        ++attempts === 1 ? Promise.resolve({ target }) : Promise.reject(
          new client.RequestFailure({
            code: "preservation.refused",
            diagnosticID: "retry-refusal",
            retry: "new-intent",
            facts: { reason: "Draft preservation unavailable" },
          }),
        ),
    },
  });
  f.reply((_id, method) =>
    method === "session.outbox.enqueue"
      ? Promise.reject(
        new client.RequestFailure({
          code: "native.refused",
          diagnosticID: "native-refusal",
          retry: "new-intent",
          facts: { reason: "Native send refused", outcome: "rejected" },
        }),
      )
      : Promise.resolve(
        method === "tasks.create" ? shellTask("task", ["selected"]) : null,
      )
  );
  const sink = f.resources.sidecars.connection("local").rpc.feedback(
    "selected",
  );
  let visible = 0;
  const release = sink.subscribe(() => {
    if (sink.current()) visible++;
  });
  try {
    const outcome = await actions.prompt([{
      kind: "text",
      text: "Retained prompt",
    }], {});
    assertEquals(outcome.kind, "refused");
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The record is the one outlet: its bubble says Not sent (D116); no
    // notice and no request feedback repeat it.
    assertEquals(f.prompts.snapshot().map((row) => row.phase), ["not-sent"]);
    assertEquals(notices, []);
    assertEquals(visible, 0);
    assertEquals(attempts, 0); // Addendum 7: no branch read for outbox Send.
    assertEquals(
      f.calls.filter((call) => call[1] === "session.outbox.enqueue").length,
      1,
    );
  } finally {
    release();
    actions.dispose();
    f.resources.stop();
  }
});

for (const kind of ["revert", "restore"] as const) {
  Deno.test(`a command or shell send still waits for the captured ${kind} mutation (addendum 7)`, async () => {
    const f = shellFixture();
    const target = { sidecarId: "local", sessionID: "selected" };
    f.entries("local", [shellEntry("selected")]);
    const entered = Promise.withResolvers<void>();
    const native = Promise.withResolvers<ReturnType<typeof shellInfo>>();
    let preserving = false;
    f.reply((_id, method, params) => {
      if (method === `session.${kind}`) {
        entered.resolve();
        return native.promise;
      }
      if (method === "session.outbox.enqueue") return ledgerReceipt(params);
      return Promise.resolve(
        method === "tasks.create" ? shellTask("task", ["selected"]) : null,
      );
    });
    const actions = client.createSessionActions({
      ...f,
      branchHistory: {
        prepare: () => Promise.resolve(),
        restored: () => {},
        beforeCommit: () => Promise.resolve(),
        beforeSend: () => {
          preserving = true;
          return Promise.resolve({ target });
        },
      },
    });
    const changing = kind === "revert"
      ? actions.revert(target, "boundary")
      : actions.restore(target);
    await entered.promise;
    const sending = actions.send(target, shellInput);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const beforeSettlement = preserving;
    const phases = f.prompts.snapshot().map((row) => row.phase);
    native.resolve(shellInfo("selected"));
    await changing;
    assertEquals((await sending).kind, "accepted");
    assertEquals(preserving, true);
    actions.dispose();
    f.resources.stop();
    assertEquals(beforeSettlement, false);
    assertEquals(phases, ["sending"]);
  });
}

Deno.test("a command or shell send still joins the revert owner's publication wait (addendum 7)", async () => {
  const f = shellFixture(),
    target = { sidecarId: "local", sessionID: "selected" };
  f.entries("local", [shellEntry("selected")]);
  const ready = Promise.withResolvers<void>();
  let preserving = false;
  const actions = client.createSessionActions({
    ...f,
    revertReady: () => ready.promise,
    branchHistory: {
      prepare: () => Promise.resolve(),
      restored: () => {},
      beforeCommit: () => Promise.resolve(),
      beforeSend: () => {
        preserving = true;
        return Promise.resolve({ target });
      },
    },
  });
  f.reply((_id, method, params) =>
    method === "session.outbox.enqueue"
      ? ledgerReceipt(params)
      : Promise.resolve(
        method === "tasks.create" ? shellTask("task", ["selected"]) : null,
      )
  );
  const sending = actions.send(target, shellInput);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const admittedEarly = preserving;
  ready.resolve();
  assertEquals((await sending).kind, "accepted");
  actions.dispose();
  f.resources.stop();
  assertEquals(admittedEarly, false);
  assertEquals(preserving, true);
});

Deno.test("session actions resolve directory from index then matching selected info then authoritative RPC", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  f.entries("local", [shellEntry("selected", "/index")]);
  assertEquals(actions.key(), "local/selected");
  assertEquals(actions.selectedEntry()?.directory, "/index");
  assertEquals(actions.info()?.directory, "/index");
  assertEquals(
    await actions.directory({ sidecarId: "local", sessionID: "selected" }),
    "/index",
  );
  f.entries("local", []);
  assertEquals(
    await actions.directory({ sidecarId: "local", sessionID: "selected" }),
    "/p",
  );
  assertEquals(f.calls, []);
  assertEquals(
    await actions.directory({ sidecarId: "remote", sessionID: "selected" }),
    "/resolved",
  );
  f.session.state.info = shellInfo("different");
  assertEquals(
    await actions.directory({ sidecarId: "local", sessionID: "selected" }),
    "/resolved",
  );
  f.session.state.selection = undefined;
  assertEquals(actions.key(), "");
  assertEquals(actions.selectedEntry(), undefined);
  assertEquals(f.calls.map((c) => c.slice(0, 2)), [["remote", "session.get"], [
    "local",
    "session.get",
  ]]);
  f.resources.stop();
});

Deno.test("session actions act uses its target directory and returns the successful action without promotion", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  assertEquals(
    await actions.act({ sidecarId: "remote", sessionID: "background" }, () => {
      f.calls.push(["action"]);
      return Promise.resolve(42);
    }),
    42,
  );
  assertEquals(f.calls, [
    ["remote", "session.get", { sessionID: "background" }],
    ["action"],
    ["remote", "projects.visit", { directory: "/resolved", active: true }],
  ]);
  f.resources.stop();
});

Deno.test("non-phantom session rename captures the target server and uses act without promotion", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  const action = actions.rename({
    sidecarId: "remote",
    sessionID: "background",
  }, "New title");
  f.session.state.selection = { sidecarId: "local", sessionID: "different" };
  await action;
  assertEquals(f.calls, [
    ["remote", "session.get", { sessionID: "background" }],
    ["remote", "session.rename", {
      sessionID: "background",
      title: "New title",
    }],
    ["remote", "projects.visit", { directory: "/resolved", active: true }],
  ]);
  f.resources.stop();
});

Deno.test("renaming a discovered session does not create a task or steal a newer selection", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  const root = { ...shellEntry("renamed"), status: "busy" as const };
  f.entries("local", [root, shellEntry("other")]);
  const project = { sidecarId: "local", directory: "/p" };
  const tabs = f.resources.tabs(project);
  tabs.observeSelection(root.id);
  assertEquals(tabs.state.selected, { kind: "discovered", sessionID: root.id });
  assertEquals(tabs.taskFor(root.id), undefined);
  const held = Promise.withResolvers<unknown>();
  const entered = Promise.withResolvers<void>();
  let persisted: ReturnType<typeof shellTask> | undefined;
  f.reply((_server, method, params) => {
    if (method === "session.rename") {
      entered.resolve();
      return held.promise;
    }
    if (method === "tasks.promote") {
      persisted = {
        ...shellTask("persisted", [root.id]),
        name: (params as { name: string }).name,
      };
      return Promise.resolve(persisted);
    }
    return Promise.resolve(null);
  });
  const renaming = actions.rename(
    { sidecarId: "local", sessionID: root.id },
    "New task name",
  );
  await entered.promise;
  assertEquals(f.calls.some((call) => call[1] === "tasks.promote"), false);
  tabs.observeSelection("other");
  held.resolve({ ...shellInfo(root.id), title: "New task name" });
  await renaming;
  assertEquals(
    f.calls.filter((call) =>
      call[1] === "session.rename" || String(call[1]).startsWith("tasks.")
    ),
    [
      ["local", "session.rename", {
        sessionID: root.id,
        title: "New task name",
      }],
    ],
  );
  assertEquals(tabs.state.sessionID, "other");
  assertEquals(persisted, undefined);
  f.resources.stop();
});

Deno.test("session fork captures its target and inclusive boundary without promoting the original", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  const action = actions.fork(
    { sidecarId: "remote", sessionID: "background" },
    "last-step",
  );
  f.session.state.selection = { sidecarId: "local", sessionID: "newer" };
  await action;
  assertEquals(f.calls, [
    ["remote", "session.get", { sessionID: "background" }],
    ["remote", "session.fork", {
      sessionID: "background",
      through: "last-step",
    }],
    ["remote", "projects.visit", { directory: "/resolved", active: true }],
  ]);
  f.resources.stop();
});

Deno.test("session compact captures its target and next-prompt model inside act without promotion", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  const pending = actions.compact({
    sidecarId: "remote",
    sessionID: "background",
  }, { provider: "chosen", model: "model" });
  f.session.state.selection = { sidecarId: "local", sessionID: "newer" };
  await pending;
  assertEquals(f.calls, [
    ["remote", "session.get", { sessionID: "background" }],
    ["remote", "session.compact", {
      sessionID: "background",
      model: { provider: "chosen", model: "model" },
    }],
    ["remote", "projects.visit", { directory: "/resolved", active: true }],
  ]);
  f.resources.stop();
});

Deno.test("revert and restore capture target RPCs inside act without promotion", async () => {
  for (const method of ["revert", "restore"] as const) {
    const f = shellFixture(), actions = client.createSessionActions(f);
    f.reply((_server, rpc) =>
      Promise.resolve(
        rpc === "session.get"
          ? shellInfo("background", "/resolved")
          : rpc === `session.${method}`
          ? shellInfo("background", "/resolved")
          : null,
      )
    );
    const target = { sidecarId: "remote", sessionID: "background" };
    const pending = method === "revert"
      ? actions.revert(target, "boundary")
      : actions.restore(target);
    f.session.state.selection = { sidecarId: "local", sessionID: "newer" };
    await pending;
    assertEquals(f.calls, [
      ["remote", "session.get", { sessionID: "background" }],
      ["remote", `session.${method}`, {
        sessionID: "background",
        ...(method === "revert" ? { messageID: "boundary" } : {}),
      }],
      ["remote", "projects.visit", { directory: "/resolved", active: true }],
    ]);
    f.resources.stop();
  }
});

Deno.test("a rejected boundary change does not reject the queued successor", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  const target = { sidecarId: "remote", sessionID: "background" };
  const entered = Promise.withResolvers<void>();
  const first = Promise.withResolvers<never>();
  f.reply((_server, rpc) => {
    if (rpc === "session.revert") {
      entered.resolve();
      return first.promise;
    }
    return Promise.resolve(
      rpc === "session.get" || rpc === "session.restore"
        ? shellInfo("background", "/resolved")
        : null,
    );
  });
  try {
    const rejected = assertRejects(() => actions.revert(target, "boundary"));
    await entered.promise;
    const queued = actions.restore(target);
    first.reject(new Error("Native revert refused"));
    await rejected;
    assertEquals((await queued).id, "background");
    assertEquals(
      f.calls.filter(([, rpc]) => rpc === "session.restore").length,
      1,
    );
  } finally {
    f.resources.stop();
  }
});

Deno.test("session removal aborts a working captured target before delete and records one successful action", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  f.entries("remote", [shellEntry("busy", "/busy")]);
  const counts = { working: 1, blocked: 0, finished: 0, unseen: 0 };
  f.resources.receive("remote", {
    t: "inbox.snapshot",
    generation: "run",
    revision: 0,
    summaryRevision: 0,
    inbox: {
      ...f.resources.inbox("remote").state.inbox,
      entities: {
        [entityKey("session", "busy")]: {
          id: "busy",
          kind: "session",
          state: "working",
          previous: "none",
          counts,
          evidence: {
            work: true,
            nativeRun: true,
            permissions: 0,
            questions: 0,
            descendants: { ...counts, working: 0 },
          },
        },
      },
    },
  });
  await actions.remove({ sidecarId: "remote", sessionID: "busy" });
  assertEquals(f.calls, [
    ["remote", "session.abort", { sessionID: "busy" }],
    ["remote", "session.delete", { sessionID: "busy" }],
    ["remote", "projects.visit", { directory: "/busy", active: true }],
  ]);
  f.resources.stop();
});

Deno.test("Stop interrupts a run that appears while its submission receipt is pending", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  f.entries("local", [shellEntry("selected")]);
  const target = { sidecarId: "local", sessionID: "selected" };
  const interrupted = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  f.reply((_sidecar, method, params) => {
    if (method === "session.abort") interrupted.resolve();
    if (method === "session.outbox.enqueue") {
      return closing.promise.then(() => ledgerReceipt(params));
    }
    return Promise.resolve(null);
  });
  const sending = actions.send(target, shellInput);
  for (
    let i = 0;
    i < 20 &&
    !f.calls.some(([, method]) => method === "session.outbox.enqueue");
    i++
  ) await new Promise((resolve) => setTimeout(resolve, 0));
  const stopping = actions.stop(target);
  const counts = { working: 1, blocked: 0, finished: 0, unseen: 0 };
  f.resources.receive("local", {
    t: "inbox.snapshot",
    generation: "run",
    revision: 0,
    summaryRevision: 0,
    inbox: {
      ...f.resources.inbox("local").state.inbox,
      entities: {
        [entityKey("session", "selected")]: {
          id: "selected",
          kind: "session",
          state: "working",
          previous: "none",
          counts,
          evidence: {
            work: true,
            nativeRun: true,
            permissions: 0,
            questions: 0,
            descendants: { ...counts, working: 0 },
          },
        },
      },
    },
  });
  await interrupted.promise;
  closing.resolve();
  await stopping;
  assertEquals((await sending).kind, "accepted");
  assertEquals(
    f.calls.filter(([, method]) => method === "session.withdraw"),
    [],
  );
  actions.dispose();
  f.resources.stop();
});

Deno.test("session actions prompt captures invocation target and enters submission once with attachment ownership", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  f.entries("local", [shellEntry("selected")]);
  const held = Promise.withResolvers<unknown>();
  const admitted = Promise.withResolvers<void>();
  const promotion = Promise.withResolvers<ReturnType<typeof shellTask>>();
  f.reply((_id, method, params) => {
    if (method === "tasks.promote") return promotion.promise;
    if (method === "session.outbox.enqueue") {
      return Promise.resolve({
        messageID: (params as { messageID: string }).messageID,
        state: { phase: "admitted" },
      });
    }
    if (method === "history.attachments") {
      admitted.resolve();
      return held.promise.then(() => ({
        items: (params as { refs: { messageID: string; partID: string }[] })
          .refs.map((ref) => ({
            ref,
            part: {
              kind: "file",
              source: "upload",
              name: ref.partID,
              mime: "text/plain",
              dataBase64: btoa(`bytes:${ref.partID}`),
            },
          })),
      }));
    }
    return Promise.resolve(null);
  });
  const parts: PromptPart[] = [
    {
      kind: "file",
      source: "history",
      name: "foreign",
      mime: "text/plain",
      size: 1,
      sidecarID: "remote",
      messageID: "m",
      partID: "foreign",
    },
    {
      kind: "file",
      source: "history",
      name: "own",
      mime: "text/plain",
      size: 1,
      messageID: "m",
      partID: "own",
    },
    { kind: "text", text: "keep" },
  ];
  const sending = actions.prompt(parts, {
    agent: "plan",
    model: { provider: "p", model: "m" },
    variant: "high",
  });
  const [captured] = f.prompts.snapshot();
  assertMatch(captured.messageID!, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  await admitted.promise;
  f.session.state.selection = { sidecarId: "remote", sessionID: "newer" };
  held.resolve(undefined);
  await sending;
  for (
    let i = 0;
    i < 12 && !f.calls.some((call) => call[1] === "projects.visit");
    i++
  ) await Promise.resolve();
  assertEquals(f.calls, [
    ["remote", "history.attachments", {
      refs: [{ messageID: "m", partID: "foreign" }],
    }],
    ["local", "history.attachments", {
      refs: [{ messageID: "m", partID: "own" }],
    }],
    ["local", "session.outbox.enqueue", {
      sessionID: "selected",
      messageID: captured.messageID,
      mode: "normal",
      delivery: "idle",
      parts: [
        {
          kind: "file",
          source: "upload",
          name: "foreign",
          mime: "text/plain",
          dataBase64: btoa("bytes:foreign"),
        },
        {
          kind: "file",
          source: "upload",
          name: "own",
          mime: "text/plain",
          dataBase64: btoa("bytes:own"),
        },
        { kind: "text", text: "keep" },
      ],
      agent: "plan",
      model: { provider: "p", model: "m" },
      variant: "high",
    }],
    ["local", "projects.visit", { directory: "/p", active: true }],
  ]);
  promotion.resolve(shellTask("task", ["selected"]));
  f.resources.stop();
});

Deno.test("session actions abort and replies use invocation-current act and never submit or promote", async () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  f.entries("local", [shellEntry("selected")]);
  f.entries("remote", [
    shellEntry("selected", "/remote"),
    shellEntry("background", "/background"),
  ]);
  await actions.abort();
  f.session.state.selection = { sidecarId: "remote", sessionID: "selected" };
  const { attention } = f.resources.sidecars.connection("remote");
  for (const [id, sessionID] of [["p", "selected"], ["b", "background"]]) {
    attention.receive({
      op: "permission.upsert",
      request: {
        id,
        sessionID,
        title: "Run checks",
        kind: "bash",
        time: 0,
        patterns: [],
        alwaysPatterns: [],
        options: standardPermissionOptions,
        detail: { kind: "bash", command: "deno task check" },
      },
    });
  }
  for (const id of ["q", "q-dismiss"]) {
    attention.receive({
      op: "question.upsert",
      request: { id, sessionID: "selected", questions: [] },
    });
  }
  await actions.permission({
    sessionID: "selected",
    requestID: "p",
    optionId: "once",
  });
  await actions.permission({
    sidecarId: "remote",
    sessionID: "background",
    requestID: "b",
    optionId: "reject",
  });
  await actions.question({ requestID: "q", answers: [] });
  await actions.question({ requestID: "q" });
  await actions.question({ requestID: "q-dismiss" });
  assertEquals(f.calls, [
    ["local", "session.abort", { sessionID: "selected" }],
    ["local", "projects.visit", { directory: "/p", active: true }],
    ["remote", "permission.reply", {
      sessionID: "selected",
      requestID: "p",
      optionId: "once",
    }],
    ["remote", "projects.visit", { directory: "/remote", active: true }],
    ["remote", "permission.reply", {
      sessionID: "background",
      requestID: "b",
      optionId: "reject",
    }],
    ["remote", "projects.visit", { directory: "/background", active: true }],
    ["remote", "question.reply", { requestID: "q", answers: [] }],
    ["remote", "projects.visit", { directory: "/remote", active: true }],
    ["remote", "question.reject", { requestID: "q-dismiss" }],
    ["remote", "projects.visit", { directory: "/remote", active: true }],
  ]);
  f.resources.stop();
});

Deno.test("session actions location and membership share the scoped human task owner", () => {
  const f = shellFixture(), actions = client.createSessionActions(f);
  f.entries("local", [
    shellEntry("root"),
    shellEntry("middle", "/p", "root"),
    shellEntry("leaf", "/p", "middle"),
  ]);
  const metadata = f.resources.inbox("local").state.inbox;
  let revision = 0;
  const tasks = (tasks: typeof metadata.tasks) =>
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "task-identity",
      revision: revision++,
      summaryRevision: 0,
      inbox: { ...metadata, tasks },
    });
  const foreign = shellTask("foreign-root", ["root"], "/other");
  tasks([
    shellTask("middle-task", ["middle"]),
    foreign,
  ]);
  const target = { sidecarId: "local", sessionID: "leaf", rootID: "root" };
  assertEquals(
    actions.location(target, "leaf"),
    "p, foreign-root",
    "same-sidecar ownership crosses checkouts without changing the native label",
  );
  assertEquals(actions.inTask(target), true);
  tasks([foreign]);
  assertEquals(actions.inTask(target), true);
  assertEquals(actions.location(target, "missing"), "foreign-root");
  f.entries("remote", [
    shellEntry("root"),
    shellEntry("middle", "/p", "root"),
    shellEntry("leaf", "/p", "middle"),
  ]);
  assertEquals(actions.inTask({ ...target, sidecarId: "remote" }), false);
  tasks([shellTask("middle-task", ["middle"])]);
  assertEquals(actions.location(target, "leaf"), "p, leaf");
  assertEquals(
    actions.inTask(target),
    false,
    "helper-only membership cannot create an independent task",
  );
  assertEquals(actions.location(target, "missing"), "");
  tasks([shellTask("human-root", ["root"])]);
  assertEquals(actions.location(target, "leaf"), "p, human-root");
  assertEquals(actions.inTask(target), true);
  assertEquals(actions.location(target, "missing"), "human-root");
  tasks([]);
  assertEquals(actions.location(target, "leaf"), "p, leaf");
  assertEquals(actions.family({ ...target, rootID: "middle" }), target);
  f.session.state.selection = target;
  assertEquals(actions.child("unknown"), {
    sidecarId: "local",
    sessionID: "unknown",
    rootID: "root",
  });
  assertEquals(actions.child("middle"), {
    sidecarId: "local",
    sessionID: "middle",
  });
  f.resources.stop();
});

Deno.test("admissions: Stop waits for every admission of its session, including one tracked while waiting", async () => {
  const admissions = createAdmissions();
  const first = Promise.withResolvers<void>(),
    second = Promise.withResolvers<void>();
  void admissions.track("a", first.promise);
  void admissions.track("b", new Promise<void>(() => {}));
  let settled = false;
  const waiting = admissions.settled("a").then(() => settled = true);
  void admissions.track("a", second.promise);
  first.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(settled, false);
  second.reject(new Error("refused"));
  await waiting;
  assertEquals(settled, true);
  await admissions.settled("none");
});

Deno.test("a Send after Edit names the recalled version it replaces, for every kind", () => {
  const rows = new Map<string, { afterRecall?: string }>([
    ["msg_edited", { afterRecall: "a".repeat(64) }],
    ["msg_fresh", {}],
  ]);
  const records = { get: (id: string) => rows.get(id) };
  assertEquals(recalledVersionOf(records, "msg_edited"), "a".repeat(64));
  assertEquals(recalledVersionOf(records, "msg_fresh"), undefined);
  assertEquals(
    recalledVersionOf(records, "msg_fresh", { afterRecall: "b".repeat(64) }),
    "b".repeat(64),
  );
});

Deno.test("addendum 6: a lost Send stays Sending and the next welcome hands the same sealed request over once", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  f.entries("local", [shellEntry("selected")]);
  const sent: unknown[] = [];
  let lose = true;
  f.reply((_id, method, params) => {
    if (method !== "session.outbox.enqueue") return Promise.resolve(null);
    sent.push(params);
    if (lose) return Promise.reject(new Error("The connection closed."));
    return ledgerReceipt(params);
  });
  const actions = client.createSessionActions(f);
  try {
    const outcome = await actions.prompt(
      [{ kind: "text", text: "Keep sending this" }],
      {},
      undefined,
      "queue",
      target,
    );
    // The browser still holds it: no Not sent, no failure.
    assertEquals(outcome.kind, "accepted");
    const [held] = f.prompts.snapshot();
    assertEquals([held.phase, "reason" in held], ["sending", false]);
    assertEquals(sent.length, 1);
    // A transport loss is not a refusal; the welcome resumes it at once.
    lose = false;
    f.servers.update((s) => s.list[0].status = "reconnecting");
    f.servers.update((s) => {
      s.list[0].status = "connected";
      s.list[0].connectionVersion = 2;
    });
    for (let i = 0; i < 5 && f.prompts.snapshot().length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assertEquals(sent.length, 2);
    // Same identity and the same bytes.
    assertEquals(sent[1], sent[0]);
    assertEquals(f.prompts.snapshot(), []);
    // A later welcome has nothing left to hand over.
    f.servers.update((s) => s.list[0].connectionVersion = 3);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(sent.length, 2);
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("addendum 6: a typed refusal ends a Send as Not sent with its reason and is never resent", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  f.entries("local", [shellEntry("selected")]);
  let sent = 0;
  f.reply((_id, method) => {
    if (method !== "session.outbox.enqueue") return Promise.resolve(null);
    sent++;
    return Promise.reject(
      new client.RequestFailure({
        code: "request.conflict",
        diagnosticID: "conflict",
        retry: "new-intent",
        facts: { reason: "That prompt identity already has different input." },
      }),
    );
  });
  const actions = client.createSessionActions(f);
  try {
    const outcome = await actions.prompt(
      [{ kind: "text", text: "Refused" }],
      {},
      undefined,
      "queue",
      target,
    );
    assertEquals(outcome.kind, "refused");
    const [row] = f.prompts.snapshot() as LocalPromptRecord[];
    assertEquals([row.phase, row.reason], [
      "not-sent",
      "That prompt identity already has different input.",
    ]);
    f.servers.update((s) => s.list[0].connectionVersion = 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(sent, 1);
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("2.314 explicit session actions acknowledge an unseen finish", async () => {
  const f = shellFixture();
  f.reply((_id, method, params) =>
    method === "session.outbox.enqueue"
      ? ledgerReceipt(params)
      : Promise.resolve(null)
  );
  f.entries("local", [
    shellEntry("selected", "/p"),
    shellEntry("child", "/p", "selected"),
  ]);
  let snapshotRevision = 0;
  const publishUnseen = (
    sessionID: string,
    terminal: number,
    runID?: string,
  ) => {
    const counts = { working: 0, blocked: 0, finished: 1, unseen: 1 };
    f.resources.receive("local", {
      t: "inbox.snapshot",
      generation: "unseen",
      revision: snapshotRevision++,
      summaryRevision: 0,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        entities: {
          [entityKey("session", sessionID)]: {
            id: sessionID,
            kind: "session",
            state: "finished",
            previous: "working",
            terminal,
            ...(runID ? { runID } : {}),
            counts,
            evidence: {
              work: false,
              permissions: 0,
              questions: 0,
              descendants: { working: 0, blocked: 0, finished: 0, unseen: 0 },
            },
          },
        },
      },
    });
  };
  const { attention } = f.resources.sidecars.connection("local");
  attention.receive({
    op: "permission.upsert",
    request: {
      id: "perm-1",
      sessionID: "selected",
      title: "Run check",
      kind: "bash",
      time: 0,
      patterns: [],
      alwaysPatterns: [],
      options: standardPermissionOptions,
      detail: { kind: "bash", command: "echo ok" },
    },
  });
  attention.receive({
    op: "question.upsert",
    request: { id: "q-1", sessionID: "selected", questions: [] },
  });
  const actions = client.createSessionActions(f);
  const seenCalls = () => f.calls.filter((call) => call[1] === "sessions.seen");
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  try {
    // 1. Prompt send acknowledges root unseen finish.
    publishUnseen("selected", 701);
    f.calls.length = 0;
    const promptOutcome = await actions.prompt(
      [{ kind: "text", text: "Thanks, next step" }],
      {},
    );
    assertEquals(promptOutcome.kind, "accepted");
    await flush();
    assertEquals(seenCalls(), [
      ["local", "sessions.seen", { sessionID: "selected", terminal: 701 }],
    ]);

    // 2. Abort acknowledges unseen finish (including child runID).
    publishUnseen("child", 702, "run-child-702");
    f.calls.length = 0;
    await actions.abort({ sidecarId: "local", sessionID: "child" });
    await flush();
    assertEquals(seenCalls(), [
      ["local", "sessions.seen", {
        sessionID: "child",
        terminal: 702,
        runID: "run-child-702",
      }],
    ]);

    // 3. Permission reply acknowledges unseen finish.
    publishUnseen("selected", 703);
    f.calls.length = 0;
    await actions.permission({
      sessionID: "selected",
      requestID: "perm-1",
      optionId: "once",
    });
    await flush();
    assertEquals(seenCalls(), [
      ["local", "sessions.seen", { sessionID: "selected", terminal: 703 }],
    ]);

    // 4. Question reply acknowledges unseen finish.
    publishUnseen("selected", 704);
    f.calls.length = 0;
    await actions.question({ requestID: "q-1", answers: [] });
    await flush();
    assertEquals(seenCalls(), [
      ["local", "sessions.seen", { sessionID: "selected", terminal: 704 }],
    ]);
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("2.345: admission keeps a model picked again with the sent value before the receipt", async () => {
  const f = shellFixture();
  const target = { sidecarId: "local", sessionID: "selected" };
  const key = "local/selected";
  const drafts = createDrafts(createState, {
    scope: "send-reselection",
    savePrompts() {},
    unavailable() {},
  });
  const actions = client.createSessionActions({
    ...f,
    drafts,
    prompts: drafts.prompts,
  });
  f.entries("local", [shellEntry("selected")]);
  const entered = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  f.reply(async (_server, method, params) => {
    if (method !== "session.outbox.enqueue") return null;
    entered.resolve(params);
    await release.promise;
    return ledgerReceipt(params);
  });
  const firstModel = { provider: "fixture", model: "first" };
  const secondModel = { provider: "fixture", model: "second" };
  const sent = drafts.writer(key)({
    ...emptyDraft(),
    input: "First prompt",
    agent: "review",
    model: firstModel,
  });
  try {
    const result = actions.prompt(
      [{ kind: "text", text: sent.input }],
      {
        agent: sent.agent,
        model: sent.model,
        selectionEdits: ["agent", "model"],
      },
      drafts.captureSend(key, sent),
      "queue",
      target,
    );
    await entered.promise;
    drafts.writer(key)((current) => ({ ...current, model: secondModel }));
    drafts.writer(key)((current) => ({ ...current, model: firstModel }));
    release.resolve();
    assertEquals((await result).kind, "accepted");
    assertEquals(drafts.current(key), { ...emptyDraft(), model: firstModel });
  } finally {
    release.resolve();
    actions.dispose();
    f.resources.stop();
  }
});
