// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { createRequestMetadata, type RequestControl } from "@otk/protocol";
import { createDrafts, pendingChoiceBytes } from "../drafts.ts";
import type { LocalPromptRecord } from "../prompt-record.ts";
import { createReload, ReloadRefused } from "../reload.ts";
import { type RememberedRequests, RequestTracker } from "../requests.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import { pendingMessage } from "../pending-send.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { RequestFailure } from "../failures.ts";
import {
  applyEditorDraftChange,
  editorOpenDraft,
  editorSave,
  insertChip,
} from "../draft-content.ts";
import { emptyDraft } from "../drafts.ts";

function attachmentDB() {
  const rows = new Map<string, string>();
  const key = (draft: string, file: string) => JSON.stringify([draft, file]);
  return {
    rows,
    put: (draft: string, file: string, value: string) => {
      rows.set(key(draft, file), value);
      return Promise.resolve();
    },
    get: (draft: string, file: string) =>
      Promise.resolve(rows.get(key(draft, file))),
    remove: (draft: string, file: string) => {
      rows.delete(key(draft, file));
      return Promise.resolve();
    },
    sweep: (keep: ReadonlySet<string>) => {
      for (const key of rows.keys()) if (!keep.has(key)) rows.delete(key);
      return Promise.resolve();
    },
  };
}

Deno.test("reload hydrates prompt and legacy attachment owners before reclaiming their bytes", async () => {
  const data = new Map<string, string>();
  const storage = {
    get length() {
      return data.size;
    },
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  };
  const db = attachmentDB();
  function open() {
    const drafts = createDrafts(undefined, {
      scope: db,
      unavailable() {},
      savePrompts(records) {
        reload.writeInput("prompts", records);
      },
    });
    const reload = createReload({
      storage,
      files: drafts.reloadFiles,
      navigate() {},
      owners: { drafts, prompts: drafts.promptReload! },
    });
    return { drafts, reload };
  }
  const key = "local/saved-branch";
  const chip = {
    id: "image",
    label: "earlier.png",
    part: {
      kind: "file" as const,
      source: "upload" as const,
      name: "earlier.png",
      mime: "image/png",
      dataBase64: "AAAA",
    },
  };
  const first = open();
  await first.reload.ready;
  first.drafts.writer(key)({
    input: "Reuse saved prompt",
    chips: [chip],
    mode: "normal",
  });
  await first.reload.persist();
  const id = first.drafts.prompts!.draft(key)?.messageID;
  const second = open();
  await second.reload.ready;
  assertEquals(second.drafts.prompts!.draft(key)?.messageID, id);
  assertEquals(second.drafts.current(key).chips[0].part, chip.part);
  await second.reload.persist();
  const third = open();
  await third.reload.ready;
  assertEquals(third.drafts.current(key).chips[0].part, chip.part);
});

Deno.test("pendingChoiceBytes preserves each keyed part until explicitly dropped", async () => {
  const bytes = pendingChoiceBytes(attachmentDB());
  await bytes.store("save", "requested", "new image");
  await bytes.store("save", "previous", "old image");
  await bytes.store("other", "requested", "another image");
  assertEquals(await bytes.read("save", "requested"), "new image");
  assertEquals(await bytes.read("save", "previous"), "old image");
  await bytes.drop("save", "requested");
  assertEquals(await bytes.read("save", "requested"), undefined);
  assertEquals(await bytes.read("save", "previous"), "old image");
  assertEquals(await bytes.read("other", "requested"), "another image");
});

Deno.test("reload retains both committed and staged editor upload bytes across checkpoints", async () => {
  for (const canonical of [false, true]) {
    const data = new Map<string, string>();
    const storage = {
      get length() {
        return data.size;
      },
      getItem: (key: string) => data.get(key) ?? null,
      key: (index: number) => [...data.keys()][index] ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    };
    const db = attachmentDB();
    const unavailable: string[] = [];
    const open = function open() {
      const drafts = createDrafts(undefined, {
        scope: db,
        unavailable: (file) => unavailable.push(file.name),
        ...(canonical
          ? {
            savePrompts(
              records: readonly import("../prompt-record.ts").PromptRecord[],
            ) {
              reload.writeInput("prompts", records);
            },
          }
          : {}),
      });
      const reload = createReload({
        storage,
        files: drafts.reloadFiles,
        navigate() {},
        owners: {
          drafts,
          ...(canonical ? { prompts: drafts.promptReload! } : {}),
        },
      });
      return { drafts, reload };
    };
    const key = "local/editor";
    const image = function image(name: string, bytes: string) {
      return insertChip(emptyDraft(), 0, 0, `@${name}`, {
        kind: "file",
        source: "upload",
        name,
        mime: "image/png",
        dataBase64: bytes,
      });
    };
    const original = image("original.png", "b3JpZ2luYWw=");
    const staged = applyEditorDraftChange(
      editorOpenDraft(original),
      () => image("staged.png", "c3RhZ2Vk"),
    );
    let current = open();
    await current.reload.ready;
    current.drafts.writer(key)(staged);
    for (let checkpoint = 0; checkpoint < 2; checkpoint++) {
      await current.reload.persist();
      assertEquals(db.rows.size, 2);
      current = open();
      await current.reload.ready;
      assertEquals(current.drafts.current(key), staged);
      assertEquals(unavailable, []);
    }
    current.drafts.writer(key)(editorSave);
    assertEquals(current.drafts.current(key).chips, staged.editor!.chips);
  }
});

function steppedReload(steps: string[]) {
  let saved: string | null = null;
  return createReload({
    storage: {
      getItem: () => saved,
      setItem: (_key: string, value: string) => {
        steps.push("checkpoint");
        saved = value;
      },
    },
    navigate: () => steps.push("navigate"),
  });
}

Deno.test("Reload saves the tab's work, then navigates", async () => {
  const steps: string[] = [];
  await steppedReload(steps).run();
  assertEquals(steps, ["checkpoint", "navigate"]);
});

Deno.test("Reload spends an automatic attempt only as it navigates", async () => {
  const steps: string[] = [];
  const reload = steppedReload(steps);
  await reload.run(() => {
    steps.push("spend");
    return false;
  });
  assertEquals(steps, ["checkpoint", "spend"]);
  steps.length = 0;
  await reload.run(() => {
    steps.push("spend");
    return true;
  });
  assertEquals(steps, ["checkpoint", "spend", "navigate"]);
});

Deno.test("input writes through before unload and its owner can retry an interrupted write", async () => {
  const values = new Map<string, string>();
  let denied = false;
  let writes = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      if (denied) throw new DOMException("No space", "QuotaExceededError");
      writes++;
      values.set(key, value);
    },
  };
  const drafts = createDrafts();
  const reload = createReload({ storage, navigate() {}, owners: { drafts } });
  await reload.ready;
  const release = reload.observeInput("drafts", drafts.subscribe);
  const write = drafts.writer("local/session");
  write((draft) => ({ ...draft, input: "one" }));
  write((draft) => ({ ...draft, input: "two" }));
  await Promise.resolve();
  assertEquals(writes, 1);
  denied = true;
  write((draft) => ({ ...draft, input: "kept in memory" }));
  await Promise.resolve();
  assertEquals(reload.failure()?.reason.includes("No space"), true);
  denied = false;
  reload.failure()?.retry();
  assertEquals(reload.failure(), undefined);
  denied = true;
  const restored = createDrafts();
  await createReload({ storage, navigate() {}, owners: { drafts: restored } })
    .ready;
  assertEquals(restored.current("local/session").input, "kept in memory");
  release();
});

Deno.test("reload restores a definitive rejection as the same settled receipt", async () => {
  const requests = new RequestTracker({ clientID: "tab", send() {} });
  requests.connect(fixtureRequests().window, 10);
  const operation = requests.start("session.prompt", {
    mode: "normal",
    sessionID: "opcv2-root",
    parts: [{ kind: "text", text: "retained rejected input" }],
  });
  requests.receive({
    t: "request.rejected",
    ref: operation.state.ref,
    error: {
      code: "native.rejected",
      diagnosticID: "rejected",
      retry: "new-intent",
      facts: { reason: "Native refused" },
    },
  });
  const restored = new RequestTracker({
    send() {
      throw new Error("Rejection must not submit input");
    },
  });
  restored.restore(requests.snapshot());
  assertEquals(restored.operations()[0].state.phase, "failed");
  await assertRejects(() => restored.operations()[0].result, RequestFailure);
  requests.stop();
  restored.stop();
});

Deno.test("reload carries mutation custody, not unresolved document demand", async (t) => {
  const metadata = createRequestMetadata();
  const kind = (method: string) => metadata.get(method)?.kind ?? "mutation";
  let bookmark: RememberedRequests | undefined;
  const requests = new RequestTracker({
    kind,
    send() {},
    storage: { load: () => undefined, save: (value) => bookmark = value },
  });
  const oldWindow = fixtureRequests().window;
  requests.connect(oldWindow, 10);
  const input = { sessionID: "opcv2-ses_blocked" };
  const read = requests.start("permission.list", input);
  const lease = requests.capture("catalogs.watch", { directory: "/project" });
  const prompt = {
    ...input,
    mode: "normal" as const,
    parts: [{ kind: "text" as const, text: "preserve this captured input" }],
  };
  const send = requests.start("session.prompt", prompt);
  const task = requests.start("tasks.create", {
    directory: "/project",
    name: "preserve this local intent",
  });
  const keys = (operations: readonly { state: { ref: { key: string } } }[]) =>
    operations.map(({ state }) => state.ref.key);
  const durable = keys([send, task]);
  const checkpoint = requests.snapshot() as {
    server: string;
    clientID: string;
    operations: { state: typeof read.state }[];
  };
  // Construct old-format records independent of what this version saved.
  const legacyDemand = [read, lease].map(({ state }) => ({
    state,
    params: state.method === "permission.list"
      ? input
      : { directory: "/project" },
    submitted: true,
  }));
  const oldBookmark = {
    ...bookmark!,
    operations: [
      ...legacyDemand.map(({ state }) => state),
      ...bookmark!.operations.filter(({ ref }) => durable.includes(ref.key)),
    ],
  };
  const nextWindow = { ...oldWindow, id: crypto.randomUUID() };

  await t.step("both writers exclude reads and leases", () => {
    assertEquals(bookmark!.operations.map(({ ref }) => ref.key), durable);
    assertEquals(keys(checkpoint.operations), durable);
    assertEquals(keys(requests.operations()), keys([read, lease, send, task]));
  });
  await t.step("legacy metadata only resumes durable receipts", () => {
    const frames: RequestControl[] = [];
    const next = new RequestTracker({
      kind,
      storage: { load: () => oldBookmark, save() {} },
      send: (frame) => frames.push(frame),
    });
    assertEquals(next.clientID, requests.clientID);
    next.connect(nextWindow, 10);
    assertEquals(keys(next.operations()), durable);
    assertEquals(frames.map((frame) => frame.t), ["request.resume"]);
    const resume = frames[0] as Extract<
      RequestControl,
      { t: "request.resume" }
    >;
    assertEquals(resume.items.map(({ ref }) => ref.key), durable);
    next.stop();
  });
  await t.step(
    "legacy checkpoint retains original input but only the new owner reads",
    () => {
      const frames: RequestControl[] = [];
      const next = new RequestTracker({
        kind,
        send: (frame) => frames.push(frame),
      });
      next.restore({
        ...checkpoint,
        operations: [
          ...legacyDemand,
          ...checkpoint.operations.filter(({ state }) =>
            durable.includes(state.ref.key)
          ),
        ],
      });
      next.connect(nextWindow, 10);
      assertEquals(keys(next.operations()), durable);
      assertEquals(frames.map((frame) => frame.t), ["request.resume"]);
      const resume = frames[0] as Extract<
        RequestControl,
        { t: "request.resume" }
      >;
      assertEquals(
        resume.items.map(({ ref, after }) => [ref.key, ref.window, after]),
        [[durable[0], oldWindow.id, 0], [durable[1], oldWindow.id, 0]],
      );
      next.receive({
        t: "request.rejected",
        ref: resume.items[0].ref,
        error: {
          code: "request.input-required",
          diagnosticID: "missing-input",
          retry: "same-intent",
        },
      });
      assertEquals(frames[1], {
        t: "request",
        ref: resume.items[0].ref,
        method: "session.prompt",
        params: prompt,
      });
      const fresh = next.start("permission.list", input);
      assertEquals(fresh.state.ref.key === read.state.ref.key, false);
      assertEquals(frames.slice(2), [{
        t: "request",
        ref: fresh.state.ref,
        method: "permission.list",
        params: input,
      }]);
      next.stop();
    },
  );
  requests.stop();
});

Deno.test("D85 generic request checkpoints never replay feature-owned guarded layout choices", () => {
  let bookmark: RememberedRequests | undefined;
  const tracker = new RequestTracker({
    send() {},
    storage: { load: () => undefined, save: (value) => bookmark = value },
  });
  tracker.connect(fixtureRequests().window, 10);
  const expectedLayout = { epoch: "prefs-epoch", order: 3 };
  const guarded = [
    tracker.capture("layout.patch", { rightCollapsed: true, expectedLayout }),
    tracker.capture("layout.project", {
      directory: "/project",
      expectedLayout,
    }),
    tracker.capture("layout.tree", { kind: "task", expectedLayout }),
  ];
  const normal = tracker.start("layout.patch", { rightWidth: 340 });
  const checkpoint = tracker.snapshot() as {
    operations: { state: typeof normal.state }[];
  };
  assertEquals(bookmark?.operations.map(({ ref }) => ref.key), [
    normal.state.ref.key,
  ]);
  assertEquals(checkpoint.operations.map(({ state }) => state.ref.key), [
    normal.state.ref.key,
  ]);
  const restored = new RequestTracker({ send() {} });
  restored.restore({
    ...checkpoint,
    operations: [
      ...checkpoint.operations,
      ...guarded.map(({ state }) => ({ state, params: { expectedLayout } })),
    ],
  });
  assertEquals(restored.operations().map(({ state }) => state.ref.key), [
    normal.state.ref.key,
  ]);
  tracker.stop();
  restored.stop();
});

Deno.test("D85 retired chrome attempt cannot resend input requested by a replacement socket", async () => {
  const frames: RequestControl[] = [];
  const tracker = new RequestTracker({ send: (frame) => frames.push(frame) });
  const { window } = fixtureRequests();
  tracker.connect(window, 10);
  let current = true;
  const old = tracker.capture("layout.patch", {
    rightView: "images",
    expectedLayout: { epoch: "old", order: 0 },
  }, { choice: { isCurrent: () => current, dispatched() {} } });
  tracker.disconnect();
  tracker.connect({ ...window, id: "new-window" }, 10);
  assertEquals(frames.map(({ t }) => t), ["request", "request.resume"]);
  current = false;
  tracker.receive({
    t: "request.rejected",
    ref: old.state.ref,
    error: {
      code: "request.input-required",
      retry: "same-intent",
      diagnosticID: "old-choice",
    },
  });
  await assertRejects(() => old.result);
  assertEquals(frames.map(({ t }) => t), ["request", "request.resume"]);
  assertEquals(tracker.operations(), []);
  tracker.stop();
});

Deno.test("opaque checkpoints preserve exact bytes without blocking new saves or readable sibling input", async () => {
  const key = "reload";
  const opaque = ' \r\n["unsaved α\u0000';
  const split = `${key}/input/`;
  const badInput = `${split}["draft","bad"]`;
  const goodInput = `${split}["draft","good"]`;
  const data = new Map([
    [key, opaque],
    [badInput, "not a tagged value"],
    [goodInput, '["value","readable draft"]'],
  ]);
  const storage = {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, bytes: string) => {
      data.set(key, bytes);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
  let draft = new Map<string, unknown>();
  function open() {
    return createReload({
      key,
      storage,
      navigate() {},
      owners: {
        draft: {
          snapshot: () => draft,
          restore(value) {
            draft = value as Map<string, unknown>;
          },
          inputs: {
            split: (value) => value as Map<string, unknown>,
            join: (values) => new Map(values),
          },
        },
      },
    });
  }
  const reload = open();
  await reload.ready;
  assertEquals(draft.get("good"), "readable draft");
  draft.set("new", "Keep editing");
  reload.writeInput("draft", draft);
  reload.checkpoint();
  assertEquals(data.has(badInput), false);
  assertEquals([...data.values()].filter((value) => value === opaque), [
    opaque,
  ]);
  const reopened = open();
  await reopened.ready;
  assertEquals(draft.get("new"), "Keep editing");
  const saved = reopened.quarantined()!;
  assertEquals(
    /^otk-checkpoint-\d{4}-\d{2}-\d{2}\.bin$/.test(saved.filename),
    true,
  );
  const copies: string[] = [];
  saved.exportTo((_filename, raw) => copies.push(raw));
  assertEquals(copies, [opaque]);
  assertEquals(open().quarantined()?.id, saved.id);
  saved.discard();
  assertEquals(data.has(saved.id), false);
  assertEquals(open().quarantined()?.id === saved.id, false);
});

Deno.test("if storage refuses quarantine, do not overwrite the only copy", async () => {
  let writes = 0;
  const reload = createReload({
    storage: {
      getItem: () => "invalid saved bytes",
      setItem() {
        writes++;
      },
    },
    navigate() {
      throw new Error("Must not reload");
    },
  });
  await assertRejects(() => reload.run());
  assertEquals(writes, 0);
});

Deno.test("Reload publishes one shared pending checkpoint and releases it on refusal", async () => {
  const saved = new Map<string, string>();
  const entered = Promise.withResolvers<void>();
  const flushed = Promise.withResolvers<void>();
  let writes = 0, navigations = 0;
  const reload = createReload({
    storage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem(key, value) {
        writes++;
        saved.set(key, value);
      },
    },
    // Draft attachments that this page could not keep refuse the reload.
    files: {
      lookup() {
        throw new Error("No attachments in this checkpoint");
      },
      load: () => Promise.resolve(),
      read: () => undefined,
      flush() {
        entered.resolve();
        return flushed.promise;
      },
      retained: () => false,
    },
    navigate() {
      navigations++;
    },
  });
  assertEquals(reload.state.pending, false);
  const first = reload.run();
  assertEquals(reload.state.pending, true);
  await entered.promise;
  assertEquals(reload.run() === first, true);
  flushed.resolve();
  await assertRejects(() => first, ReloadRefused);
  assertEquals(writes, 1);
  assertEquals(reload.state.pending, false);
  assertEquals(navigations, 0);
  await assertRejects(() => reload.run(), ReloadRefused);
  assertEquals(writes, 2);
});

Deno.test("Reload retains pending-send payload and its original custody identity, without a new send", async () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
  };
  const frames: unknown[] = [];
  const requests = new RequestTracker({
    clientID: "tab",
    send: (frame) => frames.push(frame),
  });
  requests.connect(fixtureRequests().window, 10);
  const input: import("@otk/protocol").PromptInput = {
    mode: "normal",
    sessionID: "tstv1-session",
    parts: [{ kind: "text", text: "do not lose or send twice" }],
    model: { provider: "p", model: "m" },
  };
  const operation = requests.start("session.prompt", input);
  const intent = { clientID: "tab", key: operation.state.ref.key };
  const projection = createTranscriptProjection();
  projection.send({
    intent,
    message: pendingMessage("msg-pending", input.sessionID, [{
      kind: "text",
      text: "do not lose or send twice",
    }]),
    phase: "pending",
  });
  const attention = new RequestLifetimes();
  attention.receive({
    op: "question.upsert",
    request: { id: "question", sessionID: input.sessionID, questions: [] },
  });
  attention.draft("question", "question", "unsaved answer");
  const reload = createReload({
    storage,
    navigate() {},
    owners: {
      requests,
      attention,
      sends: { snapshot: () => projection.pendingSends(), restore() {} },
    },
  });
  await reload.run();
  requests.stop();
  const resumed: unknown[] = [];
  const next = new RequestTracker({
    send: (frame) => resumed.push(frame),
  });
  const restoredAttention = new RequestLifetimes();
  const restoredProjection = createTranscriptProjection();
  createReload({
    storage,
    navigate() {},
    owners: {
      requests: next,
      attention: restoredAttention,
      sends: {
        snapshot() {},
        restore(value) {
          for (
            const send of value as ReturnType<typeof projection.pendingSends>
          ) restoredProjection.send(send);
        },
      },
    },
  });
  assertEquals(next.snapshot(), requests.snapshot());
  assertEquals(
    restoredProjection.pendingSends()[0].message,
    projection.pendingSends()[0].message,
  );
  assertEquals(
    restoredAttention.draft("question", "question"),
    "unsaved answer",
  );
  next.connect({ ...fixtureRequests().window, id: "new-server-window" }, 10);
  assertEquals(resumed.length, 1);
  assertEquals((resumed[0] as { t: string }).t, "request.resume");
  assertEquals(
    (next.snapshot() as { operations: { state: { ref: { key: string } } }[] })
      .operations[0].state.ref.key,
    intent.key,
  );
  next.stop();
});

Deno.test("Reload hands off a Sending prompt's large upload by reference, without repeating Send", async () => {
  const metadata = new Map<string, string>();
  const storage = {
    get length() {
      return metadata.size;
    },
    key: (i: number) => [...metadata.keys()][i] ?? null,
    getItem: (key: string) => metadata.get(key) ?? null,
    setItem(key: string, value: string) {
      if (2 * (key.length + value.length) > 5 * 1024 * 1024) {
        throw new DOMException("Tab storage is full", "QuotaExceededError");
      }
      metadata.set(key, value);
    },
  };
  const sessionID = "opcv2-session";
  const key = `local/${sessionID}`;
  const bytes = "AAAA".repeat(349_525) + "AA=="; // One MiB raw.
  const part = {
    kind: "file",
    source: "upload",
    name: "pending.bin",
    mime: "application/octet-stream",
    dataBase64: bytes,
  } as const;
  const db = attachmentDB();
  function open(send: (frame: { t: string }) => void, clientID?: string) {
    const drafts = createDrafts(undefined, {
      scope: db,
      savePrompts: (rows) => reload.writeInput("prompts", rows),
      unavailable: () => {
        throw new Error("Expected retained attachment");
      },
    });
    const requests = new RequestTracker({
      ...(clientID ? { clientID } : {}),
      send,
    });
    let navigations = 0;
    const reload = createReload({
      storage,
      files: drafts.reloadFiles,
      navigate: () => navigations++,
      owners: { drafts, prompts: drafts.promptReload!, requests },
    });
    return {
      drafts,
      prompts: drafts.prompts!,
      requests,
      reload,
      navigations: () => navigations,
    };
  }
  const sent: { t: string }[] = [];
  const first = open((frame) => sent.push(frame), "tab");
  await first.reload.ready;
  first.drafts.writer(key)({
    input: "Original draft",
    mode: "normal",
    chips: [{ id: "upload", label: "pending.bin", part }],
  });
  const record = first.prompts.draft(key)!;
  assertEquals(first.prompts.send(record.messageID), true);
  first.requests.connect(fixtureRequests().window, 10);
  const operation = first.requests.start("session.outbox.enqueue", {
    sessionID,
    messageID: record.messageID,
    mode: "normal",
    parts: [part],
  });
  void operation.result.catch(() => {});
  first.drafts.writer(key)({ input: "Newer edit", mode: "normal", chips: [] });
  try {
    assertEquals(sent.map(({ t }) => t), ["request"]);
    await first.reload.run();
    assertEquals(first.navigations(), 1);
    assertEquals(
      [...metadata.values()].some((value) =>
        value.includes(bytes.slice(0, 64))
      ),
      false,
    );
    first.requests.disconnect();
    const resumed: { t: string }[] = [];
    const next = open((frame) => resumed.push(frame));
    try {
      await next.reload.ready;
      assertEquals(next.drafts.current(key).input, "Newer edit");
      const restored = next.prompts.get(record.messageID) as LocalPromptRecord;
      assertEquals(restored.phase, "sending");
      assertEquals(restored.content.chips[0]?.part, part);
      assertEquals(next.requests.snapshot(), first.requests.snapshot());
      next.requests.connect(fixtureRequests().window, 10);
      // Send is never repeated: the record's exact ID is reconciled instead.
      assertEquals(resumed.filter(({ t }) => t === "request"), []);
    } finally {
      next.requests.stop();
    }
  } finally {
    first.requests.stop();
  }
});

Deno.test("Reload checkpoints all drafts, editor bytes and explicit Default before navigation", async () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
  };
  const drafts = createDrafts();
  drafts.writer("local/session")({
    input: "unsent",
    chips: [],
    mode: "normal",
    variant: undefined,
    editor: { text: "not saved yet" },
  });
  let navigations = 0;
  const reload = createReload({
    storage,
    navigate: () => {
      navigations++;
    },
    owners: { drafts },
  });
  await reload.run();
  assertEquals(navigations, 1);
  const restored = createDrafts();
  createReload({ storage, navigate() {}, owners: { drafts: restored } });
  assertEquals(
    restored.current("local/session"),
    drafts.current("local/session"),
  );
  assertEquals(
    Object.hasOwn(restored.current("local/session"), "variant"),
    true,
  );
});

Deno.test("Draft attachment cleanup follows the prompt record's receipt, discard, removal and startup reachability", async () => {
  const db = attachmentDB();
  const key = "local/cleanup";
  const drafts = createDrafts(undefined, {
    scope: db,
    unavailable() {},
    savePrompts() {},
  });
  const prompts = drafts.prompts!;
  const write = drafts.writer(key);
  const put = (id: string) =>
    write({
      input: id,
      mode: "normal",
      chips: [{
        id,
        label: `${id}.bin`,
        part: {
          kind: "file",
          source: "upload",
          name: `${id}.bin`,
          mime: "application/octet-stream",
          dataBase64: "AQID",
        },
      }],
    });
  const keys = () => [...db.rows.keys()].map((key) => JSON.parse(key)[1]);
  // The Sending record holds its upload until the ledger's receipt.
  put("sent");
  const sent = prompts.draft(key)!.messageID;
  prompts.send(sent);
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), ["sent"]);
  prompts.receipt(sent);
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), []);
  // A Not sent record keeps it; Edit then discarding the draft drops it.
  put("discarded");
  const failed = prompts.draft(key)!.messageID;
  prompts.send(failed);
  prompts.failSend(failed, "refused");
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), ["discarded"]);
  prompts.edit(failed);
  write({ input: "", mode: "normal", chips: [] });
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), []);
  put("removed");
  drafts.drop(key);
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), []);
  await db.put(key, "orph", "AQID");
  const reopened = createDrafts(undefined, { scope: db, unavailable() {} });
  const reload = createReload({
    files: reopened.reloadFiles,
    storage: null,
    navigate() {},
  });
  await reload.ready;
  assertEquals(keys(), []);
});

Deno.test("Attachment quota refusal preserves the exact live draft and checkpoints its text", async () => {
  const db = attachmentDB();
  const unavailable: string[] = [];
  const drafts = createDrafts(undefined, {
    scope: {
      ...db,
      put: () => Promise.reject(new DOMException("full", "QuotaExceededError")),
    },
    unavailable: (file) => unavailable.push(file.name),
  });
  let saved: string | null = null;
  const storage = {
    getItem: () => saved,
    setItem: (_: string, value: string) => saved = value,
  };
  const reload = createReload({
    storage,
    files: drafts.reloadFiles,
    owners: { drafts },
    navigate: () => {
      throw new Error("Must not navigate past unretained data");
    },
  });
  await reload.ready;
  const key = "local/kept";
  const part = {
    kind: "file",
    source: "upload",
    mime: "image/png",
    name: "keep.png",
    dataBase64: "AQID",
  } as const;
  const draft = drafts.writer(key)({
    input: "Keep exact text",
    mode: "normal",
    chips: [{ id: "png", label: part.name, part }],
  });
  await assertRejects(() => reload.run(), ReloadRefused);
  assertEquals(unavailable, [part.name]);
  assertEquals(drafts.captureSend(key, draft).draft.chips[0].part, part);
  const fresh = createDrafts(undefined, {
    scope: db,
    unavailable: (file) => unavailable.push(file.name),
  });
  await createReload({
    storage,
    navigate() {},
    owners: { drafts: fresh },
    files: fresh.reloadFiles,
  }).ready;
  assertEquals(fresh.current(key).input, draft.input);
  assertEquals(!!fresh.current(key).chips[0].error, true);
  assertEquals(unavailable, [part.name, part.name]);
});

Deno.test("storage refusal prevents Reload and retains input", async () => {
  const drafts = createDrafts();
  drafts.writer("session")({ input: "keep me", chips: [], mode: "normal" });
  let navigations = 0;
  const reload = createReload({
    storage: {
      getItem: () => null,
      setItem() {
        throw new Error("quota");
      },
    },
    navigate: () => {
      navigations++;
    },
    owners: { drafts },
  });
  await assertRejects(() => reload.run());
  assertEquals(navigations, 0);
  assertEquals(drafts.current("session").input, "keep me");
});
