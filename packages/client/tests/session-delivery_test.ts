// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  createSessionDelivery,
  SEND_OBSERVATION_MS,
} from "../session-delivery.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import type { TranscriptOwner } from "../transcript.ts";
import type {
  AssistantMessage,
  PromptEvidence,
  PromptReceipt,
  UserMessage,
  WithdrawReceipt,
} from "@otk/protocol";
import { RequestFailure } from "../failures.ts";
import { pendingMessage } from "../pending-send.ts";
import type { SendOutcome } from "../send-outcome.ts";
import { createDrafts, type Draft, emptyDraft } from "../drafts.ts";
import {
  createPromptRecords,
  type LocalPromptRecord,
} from "../prompt-record.ts";
import { createSessionSubmission } from "../session-submission.ts";

Deno.test("Stop availability includes shared unstarted outbox items, not forwarding or failed items", () => {
  const { owner } = fixture();
  const states = [
    "queued",
    "needs-consent",
    "forwarding",
    "uncertain",
    "rejected",
  ] as const;
  owner.outbox(states.map((state, i) => ({
    messageID: state,
    state,
    createdAt: i,
    intent: "queue",
    parts: [],
  })));
  assertEquals(owner.state.unstarted.map(({ messageID }) => messageID), [
    "queued",
    "needs-consent",
  ]);
  owner.outbox([]);
  assertEquals(owner.state.unstarted, []);
  owner.stop();
});

Deno.test("a durable branch hold publishes Send anyway bound to this ID and boundary, and Edit recalls the ID", async () => {
  const calls: string[][] = [];
  const owner = createSessionDelivery({
    target: { sidecarId: "server", sessionID: "session" },
    title: () => undefined,
    transcript: () => undefined,
    consentOutbox(id, boundary) {
      calls.push([id, boundary]);
      return Promise.resolve(true);
    },
    recallOutbox(id) {
      calls.push([id]);
      return Promise.resolve(true);
    },
  });
  const hold = {
    messageID: "prompt",
    createdAt: 1,
    parts: [],
    state: "needs-consent" as const,
    intent: "queue" as const,
    consentBoundary: "exact",
  };
  owner.outbox([hold]);
  const notice = owner.presentation("prompt")?.consent;
  assertEquals(notice?.actions.map(({ label }) => label), [
    "Send anyway",
    "Edit",
  ]);
  notice?.actions[0].run();
  assertEquals(owner.presentation("prompt")?.consent?.actions, []);
  await Promise.resolve();
  await Promise.resolve();
  owner.presentation("prompt")?.consent?.actions[1].run();
  assertEquals(calls, [["prompt", "exact"], ["prompt"]]);
  owner.outbox([]);
  notice?.actions[0].run();
  assertEquals(calls, [["prompt", "exact"], ["prompt"]]);
  owner.stop();
});

Deno.test("D87 reports a rejection only in the tab that submitted that ID", () => {
  const { owner } = fixture();
  owner.outbox([{
    messageID: "another-tab",
    state: "rejected",
    parts: [],
    createdAt: 1,
    intent: "queue",
    reason: "Invalid selection",
  }]);
  assertEquals(owner.submitted("another-tab"), false);
  assertEquals(owner.presentation("another-tab")?.phase, "failed");
  owner.stop();
});

Deno.test("D117 moves the restored Sending bubble to the status row without a gap or browser mirror", async () => {
  const local: LocalPromptRecord = {
    session: "server/opcv2-root",
    messageID: "restored",
    phase: "sending",
    content: { ...emptyDraft(), input: "Kept input" },
  };
  let durable = [local.messageID];
  const published: Array<[boolean, string | undefined, string[]]> = [];
  const prompts = createPromptRecords({
    save(rows) {
      durable = rows.map((row) => row.messageID);
    },
    publish() {
      observe();
    },
  });
  const { owner, projection } = fixture(
    undefined,
    undefined,
    "normal",
    (id) => {
      const row = prompts.get(id);
      return row?.phase === "merged" ? undefined : row;
    },
  );
  function observe() {
    published.push([
      !!projection.entry(local.messageID)?.send,
      owner.presentation(local.messageID)?.label,
      durable,
    ]);
  }
  prompts.restore([local]);
  owner.localPrompt(local);
  assertEquals(owner.presentation(local.messageID)?.label, "Sending");
  assertEquals(
    projection.entry(local.messageID)?.send?.message.id,
    local.messageID,
  );
  // The hydration publication precedes acquisition of the transcript view.
  published.length = 0;
  const stop = owner.subscribe(observe);
  try {
    await prompts.reconcile(local.messageID, () =>
      Promise.resolve({
        handoff() {
          owner.adoptOutboxItem({
            messageID: local.messageID,
            state: "queued",
            intent: "queue",
            createdAt: 1,
            parts: [{ kind: "text", text: local.content.input }],
          });
        },
      }));
    owner.clearLocalPrompt(local.messageID);
    assertEquals(prompts.get(local.messageID), undefined);
    assert(published.length > 0);
    for (const snapshot of published) {
      assertEquals(snapshot, [true, "Queued", []]);
    }
    owner.outbox([], [{ messageID: local.messageID, state: "forwarded" }]);
    assertEquals(
      projection.entry(local.messageID)?.send?.message.id,
      local.messageID,
    );
  } finally {
    stop();
    owner.stop();
  }
});

function fixture(
  committed?: (message: UserMessage) => void,
  withdraw?: (id: string) => Promise<WithdrawReceipt>,
  observation: "normal" | "missing" | "no-entry" = "normal",
  localRecord?: (id: string) => LocalPromptRecord | undefined,
  checkSubmission?: (id: string) => Promise<PromptEvidence>,
) {
  const projection = createTranscriptProjection();
  const listeners = new Set<() => void>(),
    timers = new Map<number, () => void>();
  let serial = 0, reads = 0, pins = 0;
  const transcript = {
    projection,
    send(value: import("../pending-send.ts").PendingSend) {
      if (observation !== "no-entry") projection.send(value);
      for (const listener of listeners) listener();
    },
    cancelSend(messageID: string) {
      projection.cancelSend(messageID);
      for (const listener of listeners) listener();
    },
    state: { clock: { epoch: "content", seq: 2 } },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pin() {
      pins++;
      return () => {
        pins--;
      };
    },
    refetch() {
      reads++;
      return Promise.resolve();
    },
    reconcile() {
      reads++;
      return Promise.resolve();
    },
  } as unknown as TranscriptOwner;
  const notices = new Map<
    string,
    import("../session-delivery.ts").SendNotice
  >();
  const owner = createSessionDelivery({
    target: { sidecarId: "server", sessionID: "opcv2-root" },
    title: () => "Captured session",
    transcript: () => observation === "missing" ? undefined : transcript,
    committed,
    notice(id, feedback) {
      if (feedback) notices.set(id, feedback);
      else notices.delete(id);
    },
    ...{ withdraw, localRecord, checkSubmission },
    clock: {
      set(run, ms) {
        assertEquals(ms, SEND_OBSERVATION_MS);
        timers.set(++serial, run);
        return serial;
      },
      clear(id) {
        timers.delete(id as number);
      },
    },
  });
  return {
    owner,
    projection,
    notices,
    message(id: string, model?: UserMessage["model"], answer = false) {
      const message: UserMessage = {
        id,
        sessionID: "opcv2-root",
        role: "user",
        time: { created: 1 },
        parts: [],
        ...(model ? { model } : {}),
      };
      const reply: AssistantMessage = {
        id: `${id}-reply`,
        sessionID: message.sessionID,
        role: "assistant",
        replyTo: id,
        model: { provider: "test", model: "test" },
        agent: "build",
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        cost: 0,
        interrupted: false,
        time: { created: 2 },
        parts: [],
      };
      projection.merge(answer ? [message, reply] : [message]);
      for (const listener of listeners) listener();
    },
    expire() {
      for (const [id, run] of timers) {
        timers.delete(id);
        run();
      }
    },
    counts: () => ({
      reads,
      pins,
      timers: timers.size,
      listeners: listeners.size,
    }),
  };
}

function localSend() {
  return {
    intent: { clientID: "tab", key: "send" },
    message: pendingMessage("pending-id", "opcv2-root", [
      { kind: "text", text: "Original draft" },
    ]),
    phase: "pending" as const,
  };
}

Deno.test("an interrupted local send is not checkpointed again and its draft survives reload", async () => {
  const drafts = createDrafts();
  const key = "server/opcv2-root";
  const value: Draft = { input: "Unsent text", chips: [], mode: "normal" };
  drafts.writer(key)(value);
  const capture = drafts.captureSend(key, value);
  const outcome = capture.take("message", () => {})!;
  const first = fixture(undefined, undefined, "missing");
  assertEquals(
    (await first.owner.restore(
      {
        id: "interrupted",
        messageID: "message",
        phase: "preparing",
        forwarded: false,
        attempted: false,
      },
      undefined,
      { outcome },
    )).kind,
    "refused",
  );
  assertEquals(first.notices.size, 1);

  const second = fixture(undefined, undefined, "missing");
  for (const saved of first.owner.snapshot()) await second.owner.restore(saved);
  const restored = createDrafts();
  restored.restore(drafts.snapshot());
  assertEquals(restored.current(key), value);
  assertEquals(restored.pendingSends(), []);
  assertEquals(second.notices.size, 0);
  first.owner.stop();
  second.owner.stop();
});

Deno.test("a restored queue entry for a missing session never runs or rearms", async () => {
  const owner = fixture(undefined, undefined, "missing");
  const missing = Promise.withResolvers<boolean>();
  let actions = 0;
  const outcome = owner.owner.restore(
    {
      id: "queued",
      phase: "queued",
      messageID: "queued-message",
      forwarded: false,
      attempted: false,
    },
    undefined,
    undefined,
    () => {
      actions++;
      return Promise.resolve(null);
    },
    {
      prompt: { sessionID: "opcv2-root", parts: [], mode: "normal" },
      ready: () => "unknown",
      missingOnRestore: () => missing.promise,
    },
  );
  assertEquals(owner.notices.size, 0);
  missing.resolve(true);
  assertEquals((await outcome).kind, "refused");
  assertEquals(owner.notices.size, 1);
  assertEquals(owner.owner.snapshot(), []);
  owner.notices.get("queued")?.dismiss?.();
  assertEquals(owner.notices.size, 0);
  assertEquals(owner.owner.presentation("queued-message"), undefined);
  assertEquals(actions, 0);
  owner.owner.stop();
});

Deno.test("an idle handoff that the native queues keeps its identity and cannot be recalled or dispatched twice", async () => {
  let runnable = false, running = true, turns = 0;
  let wake = () => {};
  const owner = createSessionDelivery({
    target: { sidecarId: "server", sessionID: "opcv2-root" },
    title: () => "Busy race",
    transcript: () => undefined,
    working: () => running,
    observeReady(listener) {
      wake = listener;
      return () => {};
    },
    withdraw() {
      throw new Error("Recall must not reach native cancellation");
    },
  });
  try {
    const entry = localSend();
    const { id, sessionID } = entry.message;
    const reply = Promise.withResolvers<void>();
    const outcome = await owner.send(
      (dispatch) => {
        dispatch();
        turns++;
        reply.resolve();
        return Promise.resolve({
          state: "queued",
          delivery: "queue",
          messageID: id,
        });
      },
      entry,
      id,
      { outcome() {} },
      {
        prompt: { sessionID, messageID: id, mode: "normal", parts: [] },
        ready: () => runnable ? "runnable" : "wait",
      },
    );
    assertEquals(outcome, { kind: "accepted", messageID: id });
    assertEquals(turns, 0);
    const staleRecall = owner.presentation(id)?.recall;
    assert(staleRecall);
    runnable = true;
    running = false;
    wake();
    await reply.promise;
    await Promise.resolve();
    assertEquals(owner.presentation(id)?.label, "Queued");
    assertEquals(owner.presentation(id)?.recall, undefined);
    staleRecall();
    wake();
    await Promise.resolve();
    assertEquals(owner.snapshot().map(({ messageID }) => messageID), [id]);
    assertEquals(turns, 1);
  } finally {
    owner.stop();
  }
});

Deno.test("durable queue admission ends the send observation clock before transcript delivery", async () => {
  const f = fixture();
  const entry = localSend();
  try {
    await f.owner.send((dispatch) => {
      dispatch();
      return Promise.resolve({ state: "queued", messageID: entry.message.id });
    }, entry);
    assertEquals(f.counts().timers, 0);
    f.expire();
    assertEquals(f.owner.state.receipts[0]?.phase, "queued");
    assertEquals(f.owner.state.receipts[0]?.feedback, undefined);
  } finally {
    f.owner.stop();
  }
});

Deno.test("Send shows the originating entry during preparation without observing native delivery yet", async () => {
  const f = fixture();
  const held = Promise.withResolvers<void>();
  const entry = localSend();
  let dispatched = false;
  const send = f.owner.send(async (dispatch) => {
    await held.promise;
    dispatch();
    dispatched = true;
    return null;
  }, entry);
  try {
    assert(f.projection.entry(entry.message.id)?.send);
    assertEquals(f.owner.state.follow, 1);
    assertEquals(f.counts().timers, 0);
    f.expire();
    assertEquals(dispatched, false);
    assertEquals(f.projection.entry(entry.message.id)?.send?.phase, "pending");
    held.resolve();
    assertEquals((await send).kind, "accepted");
    assertEquals(dispatched, true);
    assertEquals(f.counts().timers, 1);
  } finally {
    held.resolve();
    f.owner.stop();
    await send;
  }
});

for (const observation of ["missing", "no-entry"] as const) {
  Deno.test(`a native acceptance with ${observation} transcript ownership watches by exact ID`, async () => {
    const f = fixture(undefined, undefined, observation);
    const entry = localSend();
    try {
      const outcome = await f.owner.send((dispatch) => {
        dispatch();
        return Promise.resolve({
          state: "accepted",
          messageID: entry.message.id,
        });
      }, entry);
      assertEquals(outcome.kind, "accepted");
      assertEquals(f.notices.size, 0);
      f.expire();
      assertEquals(
        f.owner.presentation(entry.message.id)?.phase,
        "unconfirmed",
      );
      assertEquals(f.notices.size, 1);
    } finally {
      f.owner.stop();
    }
  });
}

Deno.test("Stop waits for a dispatched receipt and never guesses an unconfirmed identity", async () => {
  const calls: string[] = [];
  const { owner } = fixture(undefined, (id) => {
    calls.push(id);
    return Promise.resolve({ state: "withdrawn" });
  });
  const receipt = Promise.withResolvers<PromptReceipt>();
  const send = owner.send(
    (dispatch) => {
      dispatch();
      return receipt.promise;
    },
    undefined,
    "send-id",
  );
  const unstarted = () => Reflect.get(owner.state, "unstarted");
  assertEquals(unstarted().length, 1);
  const stop = Reflect.get(owner, "withdraw").call(owner);
  assertEquals(unstarted()[0].stopping, true);
  assertEquals(calls, []);
  receipt.resolve({ messageID: "native-id", state: "queued" });
  assertEquals(await stop, [{
    messageID: "native-id",
    state: "withdrawn",
    custody: false,
  }]);
  assertEquals((await send).kind, "withdrawn");
  assertEquals(calls, ["native-id"]);
  assertEquals(unstarted(), []);
});

Deno.test("D113: Stop uses the held shell's started receipt instead of withdrawing a prompt", async () => {
  const calls: string[] = [];
  const { owner, counts, notices } = fixture(undefined, (id) => {
    calls.push(id);
    return Promise.resolve({ state: "absent" });
  });
  const messageID = "shell-id";
  const started = { state: "started", messageID } as const;
  const receipt = Promise.withResolvers<PromptReceipt>();
  const outcomes: SendOutcome[] = [];
  const send = owner.send(
    (dispatch) => {
      dispatch();
      return receipt.promise;
    },
    undefined,
    messageID,
    {
      outcome(value) {
        outcomes.push(value);
      },
    },
  );
  try {
    const stop = owner.withdraw();
    assertEquals(owner.state.unstarted[0]?.stopping, true);
    receipt.resolve(started);
    assertEquals(await stop, [{ ...started, custody: true }]);
    assertEquals(calls, []);
    const outcome = { kind: "started", messageID } as const;
    assertEquals(await send, outcome);
    assertEquals(outcomes, [outcome]);
    assertEquals(owner.state.unstarted, []);
    assertEquals(counts().timers, 0);
    assertEquals(notices.size, 0);
  } finally {
    receipt.resolve(started);
    owner.stop();
  }
});

for (const hasEntry of [true, false]) {
  Deno.test(`native reply evidence retires unstarted work; ${hasEntry ? "a prompt settles immediately" : "an entry-less command awaits its exchange"}`, async () => {
    const f = fixture();
    const receipt = Promise.withResolvers<PromptReceipt>();
    const entry = hasEntry ? localSend() : undefined;
    const id = entry?.message.id ?? "prompt";
    const seen: SendOutcome["kind"][] = [];
    const pending = f.owner.send(
      (dispatch) => {
        dispatch();
        return receipt.promise;
      },
      entry,
      id,
      {
        outcome: (value) => {
          seen.push(value.kind);
        },
      },
    );
    let finished = false;
    void pending.then(() => finished = true);
    f.message(id, undefined, true);
    try {
      assertEquals(f.owner.state.unstarted.length, 0);
      assertEquals(seen, ["committed", "started"]);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      assertEquals(finished, hasEntry);
    } finally {
      receipt.resolve({ messageID: id, state: "accepted" });
      await pending;
      f.owner.stop();
    }
    assertEquals(finished, true);
  });
}

Deno.test("an unconfirmed Stop keeps custody recoverable without using a guessed ID", async () => {
  const calls: string[] = [];
  const { owner } = fixture(undefined, (id) => {
    calls.push(id);
    return Promise.resolve({ state: "withdrawn" });
  });
  const drafts = createDrafts();
  const write = drafts.writer("target");
  const draft = write((value) => ({ ...value, input: "/native argument" }));
  const capture = drafts.captureSend("target", draft);
  let outcome: ReturnType<typeof capture.take>;
  const result = await owner.send(
    (dispatch) => {
      dispatch();
      return Promise.resolve({
        state: "unconfirmed",
        reason: "The command did not return a native ID.",
      });
    },
    undefined,
    "browser-id",
    {
      admit(id, check) {
        outcome = capture.take(id, check);
      },
      outcome(value) {
        return outcome?.(value);
      },
    },
  );
  assertEquals(result.kind, "unconfirmed");
  assertEquals((await owner.withdraw())[0].state, "unconfirmed");
  assertEquals(calls, []);
  assertEquals(drafts.current("target").input, "");
  const [recovery] = drafts.recoveries("target");
  assertEquals(recovery.cause, "stop-unconfirmed");
  recovery.run();
  assertEquals(drafts.current("target").input, "/native argument");
});

for (const outcome of ["rejected", "unobserved", "preparing"] as const) {
  Deno.test(`reload reattaches ${outcome} input to the existing send lifecycle`, async () => {
    const f = fixture();
    const entry = {
      intent: { clientID: "tab", key: "restored" },
      message: pendingMessage("restored-message", "opcv2-root", [{
        kind: "text",
        text: "Keep these original bytes",
      }]),
      phase: "pending" as const,
      dispatched: outcome !== "preparing",
    };
    f.projection.send(entry);
    const result = Promise.withResolvers<PromptReceipt | null>();
    void result.promise.catch(() => {});
    const resume = (f.owner as typeof f.owner & {
      resume?(
        value: typeof entry,
        result?: Promise<PromptReceipt | null>,
      ): void;
    }).resume;
    resume?.(entry, outcome === "preparing" ? undefined : result.promise);
    if (outcome === "rejected") {
      result.reject(
        new RequestFailure({
          code: "native.rejected",
          retry: "new-intent",
          diagnosticID: "restored-rejection",
          facts: {
            reason: "Native refused the original send",
            outcome: "rejected",
          },
        }),
      );
      for (let n = 0; n < 10; n++) await Promise.resolve();
    } else if (outcome === "unobserved") f.expire();
    const restored = f.projection.entry(entry.message.id)?.send;
    assertEquals(
      f.owner.presentation(entry.message.id)?.phase,
      outcome === "unobserved" ? "unconfirmed" : "failed",
    );
    assertEquals(restored?.message.parts, entry.message.parts);
    const feedback = f.notices.get(entry.intent.key);
    assert(feedback?.failure);
    if (outcome === "preparing") {
      assert(
        feedback.failure.reason.includes(
          "before this message was sent",
        ),
      );
    } else if (outcome === "rejected") {
      assertEquals(
        feedback.failure.reason,
        "Native refused the original send",
      );
      assertEquals(
        feedback.action,
        undefined,
        "do not offer Reload as a new-intent Retry",
      );
    } else {
      assert(feedback.failure.reason.includes("not been observed"));
      assertEquals(feedback.action?.label, "Check send");
      feedback.action?.run();
      await Promise.resolve();
      assertEquals(f.counts().reads, 1);
    }
    f.message(entry.message.id);
    assertEquals(f.notices.size, 0);
    assertEquals(
      f.projection.entry(entry.message.id)?.send?.phase,
      "committed",
    );
    result.resolve({ messageID: entry.message.id, state: "accepted" });
    await Promise.resolve();
    f.owner.stop();
  });
}

Deno.test("a restored rejection returns to draft custody without replaying the original intent", async () => {
  const f = fixture();
  const entry = { ...localSend(), dispatched: true };
  const result = Promise.withResolvers<PromptReceipt | null>();
  const seen: SendOutcome[] = [];
  try {
    f.projection.send(entry);
    Reflect.apply(f.owner.resume, f.owner, [entry, result.promise, {
      outcome(value: SendOutcome) {
        seen.push(value);
        return true;
      },
    }]);
    result.reject(
      new RequestFailure({
        code: "native.rejected",
        retry: "new-intent",
        diagnosticID: "rejection",
        facts: { outcome: "rejected", reason: "Refused" },
      }),
    );
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assertEquals(seen.map((result) => result.kind), ["failed"]);
    assertEquals(f.notices.get(entry.intent.key)?.action, undefined);
  } finally {
    f.owner.stop();
  }
});

Deno.test("send custody sees live commitment while the dispatch promise is held", async () => {
  const f = fixture();
  const reply = Promise.withResolvers<PromptReceipt>();
  const seen: SendOutcome[] = [];
  const pending = f.owner.send(
    (dispatch) => {
      dispatch();
      return reply.promise;
    },
    undefined,
    "native-send",
    {
      outcome: (value) => {
        seen.push(value);
      },
    },
  );
  try {
    f.message("unrelated");
    assertEquals(seen, []);
    f.message("native-send");
    assertEquals(seen, [{ kind: "committed", messageID: "native-send" }]);
  } finally {
    reply.resolve({ messageID: "native-send", state: "accepted" });
    await pending;
    f.owner.stop();
  }
});

Deno.test("send custody stays correlated after an unconfirmed receipt disappears", async () => {
  const f = fixture();
  const seen: SendOutcome[] = [];
  try {
    await f.owner.send(
      (dispatch) => {
        dispatch();
        return Promise.resolve({
          state: "unconfirmed",
          reason: "Cannot confirm",
        });
      },
      undefined,
      "native-send",
      {
        outcome: (value) => {
          seen.push(value);
        },
      },
    );
    assertEquals(f.notices.size, 1);
    f.message("native-send");
    f.message("native-send");
    assertEquals(f.notices.size, 0);
    assertEquals(seen.map((value) => value.kind), ["unconfirmed", "committed"]);
  } finally {
    f.owner.stop();
  }
});

Deno.test("send custody restores the untouched composer once with its whole original draft", async () => {
  const f = fixture();
  const drafts = createDrafts();
  const key = "server/session";
  const original: Draft = {
    input: "  exact\nraw text ",
    mode: "shell",
    agent: "reviewer",
    variant: undefined,
    editor: { text: "unsaved editor buffer", chipID: "image" },
    chips: [{
      id: "image",
      label: "image.png",
      part: {
        kind: "file",
        source: "upload",
        name: "image.png",
        mime: "image/png",
        dataBase64: "ABCD",
      },
    }],
  };
  const draft = drafts.writer(key)(original);
  const submit = createSessionSubmission({
    sessionID: "opcv2-root",
    delivery: f.owner,
    directory: () => Promise.resolve("/p"),
    inbox: { visit: () => Promise.resolve() },
  });
  const capture = drafts.captureSend?.(key, draft);
  const response = Promise.withResolvers<PromptReceipt>();
  const dispatched = Promise.withResolvers<string>();
  const outcome = submit(
    (_opts, dispatch, id) => {
      dispatch();
      dispatched.resolve(id);
      return response.promise;
    },
    "composer",
    undefined,
    capture,
  );
  try {
    const id = await dispatched.promise;
    assertEquals(drafts.current(key), {
      input: "",
      chips: [],
      mode: "normal",
      agent: "reviewer",
      variant: undefined,
    });
    response.reject(
      new RequestFailure({
        code: "native.refused",
        diagnosticID: "known",
        retry: "new-intent",
        facts: { outcome: "rejected" },
      }),
    );
    await outcome;
    assertEquals(drafts.current(key), original);
    assertEquals(drafts.recoveries(key), []);
    drafts.writer(key)((value) => ({ ...value, input: "newer" }));
    f.message(id);
    assertEquals(drafts.current(key).input, "newer");
  } finally {
    f.owner.stop();
  }
});

Deno.test("send bookkeeping observes only its canonical native identity once, including admission before acknowledgement", async () => {
  const seen: UserMessage[] = [], f = fixture((message) => seen.push(message));
  const acknowledgement = Promise.withResolvers<PromptReceipt>();
  const pending = f.owner.send(() => acknowledgement.promise, {
    intent: { clientID: "tab", key: "own-send" },
    message: pendingMessage("sent", "opcv2-root", [{
      kind: "text",
      text: "No catalog default yet",
    }]),
    phase: "pending",
  });
  assertEquals(seen, []);
  f.message("unrelated", { provider: "other", model: "other" });
  assertEquals(seen, []);
  f.message("sent", { provider: "native", model: "applied-default" });
  assertEquals(seen.map((message) => message.model), [{
    provider: "native",
    model: "applied-default",
  }]);
  acknowledgement.resolve({ messageID: "sent", state: "accepted" });
  await pending;
  f.message("sent", { provider: "native", model: "applied-default" });
  f.owner.presented(["sent"]);
  assertEquals(seen.length, 1);
  f.owner.stop();
});

Deno.test("applied prompt bookkeeping survives presentation before native model metadata", async () => {
  const seen: UserMessage[] = [], f = fixture((message) => seen.push(message));
  const sending = f.owner.send(
    () => Promise.resolve({ messageID: "sent", state: "accepted" }),
    {
      intent: { clientID: "tab", key: "metadata-later" },
      message: pendingMessage("sent", "opcv2-root", [{
        kind: "text",
        text: "Send",
      }]),
      phase: "pending",
    },
  );
  await Promise.resolve();
  f.message("sent");
  assertEquals(await sending, { kind: "accepted", messageID: "sent" });
  assertEquals(seen, []);
  f.owner.presented(["sent"]);
  assertEquals(f.notices.size, 0);
  f.message("unrelated", { provider: "other", model: "other" });
  assertEquals(seen, []);
  f.message("sent", { provider: "native", model: "applied-later" });
  f.message("sent", { provider: "native", model: "applied-later" });
  assertEquals(seen.map((message) => message.model), [{
    provider: "native",
    model: "applied-later",
  }]);
  f.owner.stop();
});

Deno.test("durable queue admission does not imply transcript commitment or expire", async () => {
  const f = fixture();
  let sends = 0;
  const sending = f.owner.send(() => {
    sends++;
    return Promise.resolve({ messageID: "sent", state: "queued" });
  });
  assertEquals((await sending).kind, "accepted");
  assertEquals(f.owner.state.receipts[0].phase, "queued");
  f.owner.presented(["other"]);
  f.expire();
  assertEquals(f.notices.size, 0);
  assertEquals(f.counts().timers, 0);
  await f.owner.reload();
  assertEquals(sends, 1);
  f.message("sent");
  assertEquals(f.owner.state.receipts[0].phase, "admitted");
  assertEquals(f.owner.state.receipts[0].feedback, undefined);
  f.owner.presented(["sent"]);
  assertEquals(f.notices.size, 0);
  f.owner.stop();
  assertEquals(f.counts().timers, 0);
  assertEquals(f.counts().listeners, 0);
});

Deno.test("presentation before native result joins the same identity without a receipt leak", async () => {
  const f = fixture(), accepted = Promise.withResolvers<PromptReceipt>();
  const pending = f.owner.send(() => accepted.promise);
  assertEquals(f.owner.state.receipts[0].phase, "submitted");
  f.message("fast");
  f.owner.presented(["fast"]);
  assertEquals(f.owner.state.receipts[0].phase, "submitted");
  accepted.resolve({ messageID: "fast", state: "accepted" });
  await pending;
  assertEquals(f.owner.presentation("fast")?.phase, "confirmed");
  assertEquals(f.counts().timers, 0);
  assertEquals(f.counts().pins, 0);
  f.owner.stop();
});

Deno.test("admission without viewport presentation is confirmed and cannot time out", async () => {
  const f = fixture();
  f.message("offscreen");
  await f.owner.send(() =>
    Promise.resolve({ messageID: "offscreen", state: "accepted" })
  );
  assertEquals(f.owner.state.receipts[0].phase, "admitted");
  f.expire();
  assertEquals(f.notices.size, 0);
  f.message("unrelated");
  assertEquals(f.notices.size, 0);
  f.owner.presented(["offscreen"]);
  assertEquals(f.owner.presentation("offscreen")?.phase, "confirmed");
  f.owner.stop();
});

Deno.test("rejected native send leaves failure and draft settlement to the requesting operation", async () => {
  const f = fixture();
  assertEquals(
    (await f.owner.send(() => Promise.reject(new Error("rejected")))).kind,
    "refused",
  );
  assertEquals(f.notices.size, 1);
  assertEquals(f.counts().reads, 0);
  assertEquals(f.owner.state.follow, 1);
  f.owner.stop();
});

Deno.test("pending input is visible before acknowledgement and commits by identity before result", async () => {
  const f = fixture(), acknowledgement = Promise.withResolvers<PromptReceipt>();
  const entry = {
    intent: { clientID: "tab", key: "send-key" },
    message: pendingMessage("msg_local", "opcv2-root", [{
      kind: "text",
      text: "Sent now",
    }]),
    phase: "pending" as const,
  };
  const sending = f.owner.send(() => acknowledgement.promise, entry);
  let duplicates = 0;
  const duplicate = f.owner.send(() => {
    duplicates++;
    return Promise.resolve(null);
  }, entry);
  assertEquals(duplicates, 0);
  assertEquals(f.projection.state.replyIDs, ["send-key"]);
  assertEquals(f.projection.entry("msg_local")?.send?.phase, "pending");
  assertEquals(f.owner.state.receipts[0].phase, "submitted");
  f.projection.reset([]); // reconnect/server restart replacement
  assertEquals(f.projection.state.replyIDs, ["send-key"]);
  f.message("msg_local");
  f.owner.presented(["msg_local"]);
  assertEquals(
    f.projection.entry("msg_local")?.send?.phase,
    "committed",
  );
  acknowledgement.resolve({ messageID: "msg_local", state: "accepted" });
  assertEquals(await sending, { kind: "committed", messageID: "msg_local" });
  assertEquals(await duplicate, { kind: "committed", messageID: "msg_local" });
  await f.owner.send(() => {
    duplicates++;
    return Promise.resolve(null);
  }, entry);
  assertEquals(duplicates, 0);
  assertEquals(f.projection.state.replyIDs, ["send-key"]);
  assertEquals(f.owner.presentation("msg_local")?.phase, "confirmed");
  f.owner.stop();
});

Deno.test("refused submission preparation retires only its unsubmitted entry, leaving the failure with its preparation owner", async () => {
  const f = fixture();
  const entry = {
    intent: { clientID: "tab", key: "preparation" },
    message: pendingMessage("msg_preparation", "opcv2-root", [{
      kind: "text",
      text: "Retained draft",
    }]),
    phase: "pending" as const,
  };
  const outcome = await f.owner.send(() =>
    Promise.reject(
      new RequestFailure({
        code: "archive.storage",
        retry: "new-intent",
        diagnosticID: "preservation",
        facts: {
          actionLabel: "Saving an earlier branch",
          reason: "Storage is full",
        },
      }),
    ), entry);
  assert(outcome.kind === "refused");
  assertEquals(outcome.reason, "Storage is full");
  assertEquals(f.projection.entry(entry.message.id), undefined);
  assertEquals(f.owner.state.receipts, []);
  assertEquals(f.counts().timers, 0);
  f.owner.stop();
});

Deno.test("unacknowledged send publishes one notice; Check send observes without another mutation", async () => {
  const f = fixture(), acknowledgement = Promise.withResolvers<PromptReceipt>();
  let sends = 0;
  const sending = f.owner.send((dispatch) => {
    dispatch();
    sends++;
    return acknowledgement.promise;
  }, {
    intent: { clientID: "tab", key: "send-key" },
    message: pendingMessage("msg_timeout", "opcv2-root", [{
      kind: "text",
      text: "Keep me",
    }]),
    phase: "pending",
  });
  f.expire();
  const feedback = f.notices.get("send-key");
  assertEquals(f.owner.presentation("msg_timeout")?.phase, "unconfirmed");
  assert(feedback?.failure);
  assert(feedback.failure.reason.includes("ten seconds"));
  assertEquals(
    feedback.failure.heading,
    "Checking whether sending prompt finished",
  );
  assertEquals(feedback.kind, "pending");
  assertEquals(feedback.action?.label, "Check send");
  feedback.action?.run();
  assertEquals(
    f.owner.presentation("msg_timeout")?.phase,
    "unconfirmed",
  );
  assertEquals(sends, 1);
  f.message("msg_timeout");
  assertEquals(f.notices.size, 0);
  acknowledgement.resolve({ messageID: "msg_timeout", state: "queued" });
  await sending;
  f.owner.stop();
});

Deno.test("dismissing a send notice preserves the bubble action and suppresses only that outcome", async () => {
  const f = fixture();
  const entry = {
    intent: { clientID: "tab", key: "send-key" },
    message: pendingMessage("msg_timeout", "opcv2-root", [{
      kind: "text",
      text: "Keep this exact input",
    }]),
    phase: "pending" as const,
  };
  await f.owner.send(function loseReceipt(dispatch) {
    dispatch();
    return Promise.resolve({ state: "unconfirmed", reason: "No receipt" });
  }, entry);
  const dismiss = f.notices.get("send-key")!.dismiss!;
  dismiss();
  assertEquals(f.notices.size, 0);
  const [saved] = f.owner.snapshot();
  assertEquals(saved.entry?.message, entry.message);
  const reload = fixture();
  void reload.owner.restore(saved);
  assertEquals(reload.notices.size, 0);
  const action = reload.owner.presentation("msg_timeout")?.consent?.actions[0];
  assertEquals(action?.label, "Check send");
  action!.run();

  const changed = fixture();
  void changed.owner.restore({
    ...saved,
    failure: { ...saved.failure!, code: "native.unknown" },
  });
  assertEquals(changed.notices.size, 1);
  f.owner.stop();
  reload.owner.stop();
  changed.owner.stop();
});

Deno.test("2.240 legacy uncertainty does not fence a newer send; exact absence keeps a recoverable draft", async () => {
  const check = Promise.withResolvers<PromptEvidence>();
  const observed = Promise.withResolvers<string>();
  const f = fixture(undefined, undefined, "normal", undefined, (id) => {
    observed.resolve(id);
    return check.promise;
  });
  const drafts = createDrafts(), key = "server/opcv2-root";
  drafts.writer(key)({ ...emptyDraft(), input: "old text" });
  const capture = drafts.captureSend(key, drafts.current(key));
  const settle = capture.take("old", () => {})!;
  settle({ kind: "unconfirmed", reason: "Prior handoff interrupted" });
  const posts: string[] = [];
  try {
    void f.owner.restore(
      {
        id: "legacy-old",
        messageID: "old",
        prompt: { mode: "normal", sessionID: "opcv2-root", parts: [] },
        entry: {
          intent: { clientID: "tab", key: "legacy-old" },
          message: pendingMessage("old", "opcv2-root", [{
            kind: "text",
            text: "old text",
          }]),
          phase: "pending",
        },
        phase: "unconfirmed",
        forwarded: true,
        attempted: true,
        failure: {
          code: "send.unconfirmed",
          diagnosticID: "legacy-old",
          retry: "none",
        },
      },
      undefined,
      { outcome: settle, recovery: () => capture.recovery?.("old") },
    );
    drafts.writer(key)({ ...emptyDraft(), input: "new draft" });
    const began = Promise.withResolvers<void>();
    void f.owner.restore(
      {
        id: "legacy-new",
        messageID: "new",
        phase: "queued",
        forwarded: false,
        attempted: false,
      },
      undefined,
      undefined,
      (dispatch) => {
        dispatch();
        posts.push("new");
        began.resolve();
        return Promise.resolve({ messageID: "new", state: "started" });
      },
      {
        ready: () => "runnable",
        prompt: { mode: "normal", sessionID: "opcv2-root", parts: [] },
      },
    );
    await Promise.resolve();
    assertEquals(posts, ["new"]);
    await began.promise;
    const checked = f.notices.get("legacy-old")?.action;
    assertEquals(checked?.label, "Check send");
    checked?.run();
    assertEquals(await observed.promise, "old");
    assertEquals(f.owner.presentation("old")?.phase, "unconfirmed");
    check.resolve({ state: "absent" });
    await check.promise;
    const result = f.owner.presentation("old")?.consent;
    assertEquals(result?.text, "Not sent");
    assertEquals(result?.actions.map(({ label }) => label), ["Recover draft"]);
    assertEquals(drafts.current(key).input, "new draft");
    assertEquals(
      f.owner.snapshot().some(({ messageID }) => messageID === "old"),
      true,
    );
    result?.actions[0].run();
    assertEquals(drafts.current(key).input, "old text\n\nnew draft");
    assertEquals(f.owner.presentation("old"), undefined);
    assertEquals(f.projection.entry("old")?.send, undefined);
    assertEquals(posts, ["new"]);
  } finally {
    f.owner.stop();
  }
});

for (const state of ["absent", "unconfirmed", "started"] as const) {
  Deno.test(`2.240 legacy withdrawal honors native ${state} verdict`, async () => {
    const calls: string[] = [];
    const { owner } = fixture(undefined, (id) => {
      calls.push(id);
      return Promise.resolve({ state });
    });
    const outcomes: SendOutcome[] = [];
    try {
      const send = owner.restore(
        {
          id: "previous",
          messageID: "same-id",
          phase: "queued",
          forwarded: true,
          attempted: true,
          entry: {
            intent: { clientID: "tab", key: "previous" },
            message: pendingMessage("same-id", "opcv2-root", []),
            phase: "pending",
          },
        },
        undefined,
        {
          outcome: (outcome) => {
            outcomes.push(outcome);
          },
        },
      );
      assertEquals(await owner.withdraw(), [{
        messageID: "same-id",
        state,
        custody: true,
      }]);
      assertEquals(calls, ["same-id"]);
      const expected = state === "absent" ? "withdrawn" : state;
      assertEquals((await send).kind, expected);
      assertEquals(outcomes.map(({ kind }) => kind), [expected]);
      if (state === "absent") {
        assertEquals(owner.presentation("same-id"), undefined);
      }
    } finally {
      owner.stop();
    }
  });
}

Deno.test("a local pending body cannot satisfy native admission or suppress read-only recovery", async () => {
  const f = fixture();
  const sending = f.owner.send(
    (dispatch) => {
      dispatch();
      return Promise.resolve({ messageID: "msg_pending", state: "accepted" });
    },
    {
      intent: { clientID: "tab", key: "send-key" },
      message: pendingMessage("msg_pending", "opcv2-root", [{
        kind: "text",
        text: "Native source still missing",
      }]),
      phase: "pending",
    },
  );
  assertEquals((await sending).kind, "accepted");
  await Promise.resolve();
  assertEquals(f.counts().reads, 1);
  assertEquals(f.owner.state.receipts[0].phase, "accepted");
  f.message("different-native-identity");
  assertEquals(f.projection.committed("msg_pending"), false);
  f.expire();
  // The entry, not a second composer outcome, owns the observation failure.
  assertEquals((await sending).kind, "accepted");
  assertEquals(f.owner.presentation("msg_pending")?.phase, "unconfirmed");
  assertEquals(f.notices.size, 1);
  f.owner.stop();
});

Deno.test("an entry committed before native acceptance settles as committed", async () => {
  const f = fixture();
  const accepted = Promise.withResolvers<
    { messageID: string; state: "accepted" }
  >();
  const sending = f.owner.send(() => accepted.promise, {
    intent: { clientID: "tab", key: "early-commit" },
    message: pendingMessage("msg_early", "opcv2-root", [{
      kind: "text",
      text: "Observed first",
    }]),
    phase: "pending",
  });
  await Promise.resolve();
  f.message("msg_early");
  accepted.resolve({ messageID: "msg_early", state: "accepted" });
  assertEquals(await sending, { kind: "committed", messageID: "msg_early" });
  f.owner.stop();
});

Deno.test("definite failure retains one prompt and reports once without a replay action", async () => {
  const f = fixture();
  let retries = 0;
  const outcome = await f.owner.send((dispatch) => {
    dispatch();
    return Promise.reject(
      new RequestFailure({
        code: "native.refused",
        retry: "new-intent",
        diagnosticID: "refused",
        facts: {
          outcome: "rejected",
          reason: "The selected model is unavailable.",
          origin: "composer",
          record: { messageID: "native-failure" },
        },
      }),
    );
  }, {
    intent: { clientID: "tab", key: "send-key" },
    message: pendingMessage("msg_failure", "opcv2-root", [{
      kind: "text",
      text: "Retained",
    }]),
    phase: "pending",
    retry: () => {
      retries++;
    },
  });
  assertEquals(outcome.kind, "failed");
  const feedback = f.notices.get("send-key");
  assertEquals(f.owner.presentation("msg_failure")?.phase, "failed");
  assert(feedback?.failure);
  assert(feedback.failure.reason.includes("selected model"));
  assertEquals(feedback.failure.reference, undefined);
  assertEquals(feedback.failure.heading, "Sending prompt failed");
  assertEquals(feedback.action, undefined);
  assertEquals(retries, 0);
  assertEquals(f.projection.state.replyIDs, ["send-key"]);
  f.owner.stop();
});

Deno.test("every correlated kind keeps canonical commitment after a lost native acknowledgement", async () => {
  const f = fixture(), response = Promise.withResolvers<PromptReceipt>();
  const sending = f.owner.send(
    (dispatch) => {
      dispatch();
      return response.promise;
    },
    undefined,
    "shell-source",
  );
  f.message("shell-source");
  response.reject(new Error("Native response lost after admission"));
  assertEquals(await sending, { kind: "committed", messageID: "shell-source" });
  f.owner.stop();
});

Deno.test("uncorrelatable native completion is explicitly unconfirmed, never committed", async () => {
  const f = fixture();
  const outcome = await f.owner.send(() =>
    Promise.resolve({
      state: "unconfirmed",
      reason: "This native command API has no identity.",
    })
  );
  assert(outcome.kind === "unconfirmed");
  assertEquals(outcome.reason, "This native command API has no identity.");
  assertEquals(f.notices.size, 1);
  assertEquals(f.counts().timers, 0);
  f.owner.stop();
});

Deno.test("owner retirement closes an outstanding send once, even if native acknowledgement arrives later", async () => {
  const f = fixture(), acknowledgement = Promise.withResolvers<PromptReceipt>();
  let outcomes = 0;
  const sending = f.owner.send((dispatch) => {
    dispatch();
    return acknowledgement.promise;
  }).then((outcome) => {
    outcomes++;
    return outcome;
  });
  f.owner.stop();
  assertEquals((await sending).kind, "unconfirmed");
  acknowledgement.resolve({ messageID: "late", state: "accepted" });
  await Promise.resolve();
  assertEquals(outcomes, 1);
  assertEquals(f.counts().timers, 0);
});

for (
  const code of [
    "request.expired",
    "request.disconnected",
    "native.4xx",
    "native.5xx",
  ]
) {
  Deno.test(`${code} reports its reason and offers only a read-only check`, async () => {
    const f = fixture();
    const outcome = await f.owner.send((dispatch) => {
      dispatch();
      return Promise.reject(
        new RequestFailure({
          code,
          diagnosticID: code,
          retry: "new-intent",
          facts: { reason: code },
        }),
      );
    });
    assert(outcome.kind === "failed");
    assertEquals(outcome.reason, code);
    assertEquals([...f.notices.values()][0]?.action?.label, "Check send");
    f.owner.stop();
  });
}
