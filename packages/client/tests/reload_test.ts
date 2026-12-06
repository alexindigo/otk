// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { createRequestMetadata, type RequestControl } from "@otk/protocol";
import { createDrafts, type Draft, pendingChoiceBytes } from "../drafts.ts";
import { createReload, ReloadRefused } from "../reload.ts";
import { type RememberedRequests, RequestTracker } from "../requests.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import { pendingMessage } from "../pending-send.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { RequestFailure } from "../failures.ts";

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

Deno.test("Reload checkpoints before probing and stays put when unreachable", async () => {
  const steps: string[] = [];
  let saved: string | null = null;
  const reload = createReload({
    storage: {
      getItem: () => saved,
      setItem: (_key: string, value: string) => {
        steps.push("checkpoint");
        saved = value;
      },
    },
    reachable: () => {
      steps.push("probe");
      return Promise.resolve(false);
    },
    navigate: () => steps.push("navigate"),
  });
  await assertRejects(() => reload.run(), ReloadRefused);
  assertEquals(steps, ["checkpoint", "probe"]);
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
  const health = Promise.withResolvers<boolean>();
  let writes = 0, navigations = 0;
  const reload = createReload({
    storage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem(key, value) {
        writes++;
        saved.set(key, value);
      },
    },
    reachable() {
      entered.resolve();
      return health.promise;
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
  assertEquals(writes, 1);
  health.resolve(false);
  await assertRejects(() => first, ReloadRefused);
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

Deno.test("Reload hands off a large pending upload by reference, without repeating Send", async () => {
  let saved: string | null = null;
  const storage = {
    getItem: () => saved,
    setItem(key: string, value: string) {
      if (2 * (key.length + value.length) > 5 * 1024 * 1024) {
        throw new DOMException("Tab storage is full", "QuotaExceededError");
      }
      saved = value;
    },
  };
  const sessionID = "opcv2-session";
  const key = `local/${sessionID}`;
  const messageID = "msg-upload";
  const bytes = "AAAA".repeat(349_525) + "AA=="; // One MiB raw.
  const parts: import("@otk/protocol").PromptPart[] = [{
    kind: "file",
    source: "upload",
    name: "pending.bin",
    mime: "application/octet-stream",
    dataBase64: bytes,
  }];
  const db = attachmentDB();
  const newDrafts = () =>
    createDrafts(undefined, {
      scope: db,
      unavailable: () => {
        throw new Error("Expected retained attachment");
      },
    });
  const drafts = newDrafts();
  const write = drafts.writer(key);
  const draft = write({
    input: "Original draft",
    mode: "normal",
    chips: [{ id: "upload", label: "pending.bin", part: parts[0] }],
  });
  const sent: { t: string }[] = [];
  const requests = new RequestTracker({
    clientID: "tab",
    send: (frame) => sent.push(frame),
  });
  requests.connect(fixtureRequests().window, 10);
  const operation = requests.start("session.prompt", {
    mode: "normal",
    sessionID,
    parts,
  });
  const intent = { clientID: "tab", key: operation.state.ref.key };
  drafts.captureSend(key, draft).take(messageID, () => {}, intent);
  write({ input: "Newer edit", mode: "normal", chips: [] });
  const projection = createTranscriptProjection();
  projection.send({
    intent,
    message: pendingMessage(messageID, sessionID, parts),
    phase: "pending",
  });
  let navigations = 0;
  const reload = createReload({
    storage,
    files: drafts.reloadFiles,
    navigate: () => navigations++,
    owners: {
      drafts,
      requests,
      sends: { snapshot: () => projection.pendingSends(), restore() {} },
    },
  });
  try {
    assertEquals(sent.map(({ t }) => t), ["request"]);
    await reload.run();
    assertEquals(navigations, 1);
    const checkpoint = storage.getItem();
    assertEquals(checkpoint?.includes(bytes.slice(0, 64)), false);
    requests.disconnect();

    const restoredDrafts = newDrafts();
    const resumed: { t: string }[] = [];
    const restoredRequests = new RequestTracker({
      send: (frame) => resumed.push(frame),
    });
    const restoredProjection = createTranscriptProjection();
    try {
      const restored = createReload({
        storage,
        files: restoredDrafts.reloadFiles,
        navigate() {},
        owners: {
          drafts: restoredDrafts,
          requests: restoredRequests,
          sends: {
            snapshot() {},
            restore(value) {
              for (
                const send of value as ReturnType<
                  typeof projection.pendingSends
                >
              ) restoredProjection.send(send);
            },
          },
        },
      });
      await restored.ready;
      assertEquals(restoredDrafts.current(key).input, "Newer edit");
      assertEquals(restoredDrafts.pendingSends(), [{ key, messageID, intent }]);
      assertEquals(restoredRequests.snapshot(), requests.snapshot());
      assertEquals(
        restoredProjection.pendingSends(),
        projection.pendingSends(),
      );
      restoredRequests.connect(fixtureRequests().window, 10);
      assertEquals(resumed.map(({ t }) => t), ["request.resume"]);
      const settle = restoredDrafts.resumeSend(key, messageID, () => {});
      settle?.({
        kind: "failed",
        certainty: "definite",
        reason: "Fixture refusal",
      });
      assertEquals(restoredDrafts.current(key).input, "Newer edit");
      assertEquals(restoredDrafts.recoveries(key)[0]?.draft, draft);
    } finally {
      restoredRequests.stop();
    }
  } finally {
    requests.stop();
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

Deno.test("Draft attachment cleanup follows receipt, discard, removal and startup reachability", async () => {
  const db = attachmentDB();
  const key = "local/cleanup";
  const drafts = createDrafts(undefined, { scope: db, unavailable() {} });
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
  const first = put("sent");
  const sent = drafts.captureSend(key, first).take("msg-sent", () => {});
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), ["sent"]);
  sent?.({ kind: "started", messageID: "msg-sent" });
  await drafts.reloadFiles!.flush();
  assertEquals(keys(), []);
  const second = put("discarded");
  const failed = drafts.captureSend(key, second).take("msg-failed", () => {});
  write({ input: "new draft", mode: "normal", chips: [] });
  failed?.({ kind: "failed", certainty: "definite", reason: "refused" });
  assertEquals(keys(), ["discarded"]);
  drafts.recoveries(key)[0].discard();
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

Deno.test("reload keeps the full captured and parked drafts and retires only the actual send", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
  const drafts = createDrafts();
  const write = drafts.writer("server/session");
  const original: Draft = {
    input: "  keep exact\nraw text ",
    mode: "shell",
    agent: "build",
    variant: undefined,
    editor: { text: "unsaved editor bytes" },
    chips: [{
      id: "attachment",
      label: "file",
      part: { kind: "text", text: "attached bytes" },
    }],
  };
  const captured = drafts.captureSend("server/session", write(original)).take(
    "first",
    () => {},
  )!;
  captured({ kind: "unconfirmed", stop: true, reason: "Not confirmed" });
  const newer = write({ input: "park these bytes", chips: [], mode: "normal" });
  drafts.recoveries("server/session")[0].run();
  const inFlight = drafts.captureSend(
    "server/session",
    drafts.current("server/session"),
  )
    .take("second", () => {})!;
  inFlight({ kind: "unconfirmed", reason: "Unknown" });
  createReload({ storage, navigate() {}, owners: { drafts } }).checkpoint();
  const next = createDrafts();
  createReload({ storage, navigate() {}, owners: { drafts: next } });
  assertEquals(next.current("server/session").input, "");
  assertEquals(
    next.recoveries("server/session").map(({ id, kind, draft }) => ({
      id,
      kind,
      draft,
    })),
    [
      { id: "first", kind: "recoverable", draft: newer },
      { id: "second", kind: "uncertain", draft: original },
    ],
  );
  assertEquals(
    Object.hasOwn(next.recoveries("server/session")[1].draft, "variant"),
    true,
  );
});
