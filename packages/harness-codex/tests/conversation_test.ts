// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { PromptSendInput } from "@otk/contract";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import { CodexError } from "../rpc.ts";
import type { ObjectValue } from "../values.ts";
import { call, fixture, threadReplies } from "./fixture.ts";
import type { Reply } from "./server.ts";

const id = ids.encode("th");
const user = (clientId: string, turnId = "t1") =>
  ["item/completed", {
    turnId,
    item: { type: "userMessage", id: `u-${clientId}`, clientId, content: [] },
    completedAtMs: 5,
  }] as [string, ObjectValue];
const ends = (status: string, turnId = "t1", extra = {}) =>
  ["turn/completed", { turn: { id: turnId, status, ...extra } }] as [
    string,
    ObjectValue,
  ];

async function started(extra: Record<string, Reply> = {}) {
  const f = fixture(threadReplies(extra));
  await f.start();
  const prompt = f.adapter.capabilities.prompt!;
  return {
    ...f,
    prompt,
    params: (method: string) =>
      f.server.received.filter((frame) => frame.method === method)
        .map((frame) => frame.params),
    send: (correlation: string, extra: Partial<PromptSendInput> = {}) =>
      prompt.send!({
        id,
        correlation,
        parts: [{ kind: "text", text: correlation }],
        ...extra,
      }, call),
  };
}

Deno.test("a send loads the thread once and starts a turn", async () => {
  const f = await started();
  assertEquals(await f.send("m1"), {
    correlation: "m1",
    message: "m1",
    state: "started",
  });
  assertEquals(f.params("turn/start"), [{
    threadId: "th",
    clientUserMessageId: "m1",
    input: [{ type: "text", text: "m1", text_elements: [] }],
  }]);
  await f.native(user("m1"), ends("completed"));
  await f.send("m2", { selection: { variant: "high" } });
  assertEquals(f.params("thread/resume"), [{
    threadId: "th",
    excludeTurns: true,
  }]);
  assertEquals(f.params("turn/start")[1].effort, "high");
  await f.adapter.stop();
});

Deno.test("a thread that Codex unloaded is loaded again before a prompt", async () => {
  const f = await started();
  for (
    const event of [
      ["thread/status/changed", { status: { type: "notLoaded" } }],
      ["thread/closed", {}],
      ["thread/status/changed", { status: { type: "idle" } }],
    ] as [string, ObjectValue][]
  ) {
    const turnID = `t${f.params("turn/start").length + 1}`;
    await f.send(turnID);
    await f.native(user(turnID, turnID), ends("completed", turnID), event);
  }
  await f.send("last");
  assertEquals(f.params("thread/resume").length, 3);
  await f.adapter.stop();
});

Deno.test("a running turn blocks a normal prompt and takes a steer", async () => {
  const f = await started();
  await f.send("m1");
  assertEquals(await f.send("m2"), {
    correlation: "m2",
    state: "blocked",
    blocker: "native-busy",
  });
  await f.send("m2", { delivery: "steer" });
  assertEquals(f.params("turn/steer")[0].expectedTurnId, "t1");
  assertEquals(
    await f.send("m3", { delivery: "steer", selection: { variant: "high" } }),
    { correlation: "m3", state: "blocked", blocker: "selection-needs-idle" },
  );
  await f.adapter.stop();
});

Deno.test("a steer that comes too late starts the next turn, once", async () => {
  const f = await started({
    "turn/steer": async (_params, child) => {
      await child.notify("turn/completed", {
        threadId: "th",
        turn: { id: "t1", status: "completed" },
      });
      throw new CodexError(-32600, "no active turn to steer");
    },
  });
  await f.send("m1");
  await f.send("m2", { delivery: "steer" });
  assertEquals(
    f.params("turn/start").map((params) => params.clientUserMessageId),
    ["m1", "m2"],
  );
  await f.adapter.stop();
});

Deno.test("an unanswered send is unknown and never repeated", async () => {
  const f = await started({ "turn/start": () => new Promise(() => {}) });
  const caller = new AbortController();
  const sending = f.prompt.send!({
    id,
    correlation: "m1",
    parts: [{ kind: "text", text: "x" }],
  }, { signal: caller.signal });
  while (!f.params("turn/start").length) {
    await f.server.child.ask("sync", "sync", {});
  }
  caller.abort();
  const failure = await assertRejects(() => sending, AdapterFailure);
  assertEquals(failure.outcome, "unknown");
  const check = () =>
    f.prompt.checkSubmission!({ id, correlation: "m1" }, call);
  assertEquals(await check(), { state: "unavailable" });
  assertEquals(f.server.child.ended, false);
  await f.server.child.exit();
  await f.until(() => f.states().length === 4);
  assertEquals(await check(), { state: "absent" });
  assertEquals(f.params("turn/start").length, 1);
  await f.adapter.stop();
});

Deno.test("a refused send is settled", async () => {
  const f = await started({
    "turn/start": () => {
      throw new CodexError(-32600, "bad");
    },
  });
  const failure = await assertRejects(() => f.send("m1"), AdapterFailure);
  assertEquals(failure.outcome, "rejected");
  assertEquals(
    await f.prompt.checkSubmission!({ id, correlation: "m1" }, call),
    { state: "absent" },
  );
  await assertRejects(() => f.send("m2", { mode: "shell" }), AdapterFailure);
  await f.adapter.stop();
});

Deno.test("an archived thread says what to do", async () => {
  const f = await started({
    "thread/resume": () => {
      throw new CodexError(-32600, "session th is archived. Run codex");
    },
  });
  await assertRejects(
    () => f.send("m1"),
    AdapterFailure,
    "Unarchive this session",
  );
  assertEquals(f.params("turn/start"), []);
  await f.adapter.stop();
});

Deno.test("stop interrupts the running turn and accepts that it just ended", async () => {
  const f = await started({
    "turn/interrupt": () => {
      throw new CodexError(-32600, "no active turn to interrupt");
    },
  });
  await f.prompt.abort!({ id }, call);
  assertEquals(f.params("turn/interrupt"), []);
  await f.send("m1");
  await f.prompt.abort!({ id }, call);
  assertEquals(f.params("turn/interrupt"), [{ threadId: "th", turnId: "t1" }]);
  await f.adapter.stop();
});

Deno.test("activity follows the turn, and a failure is cleared by the next one", async () => {
  const f = await started();
  await f.send("m1");
  await f.native(
    user("m1"),
    ["item/started", {
      turnId: "t1",
      item: { type: "agentMessage", id: "a1", text: "" },
    }],
    ends("failed", "t1", { error: { message: "No quota" } }),
  );
  assertEquals(
    f.activities().map(({ state, reply, outcome, cause }) => [
      state,
      reply,
      outcome,
      cause,
    ]),
    [
      ["busy", undefined, undefined, undefined],
      ["busy", "codex:t1:reply:1", undefined, undefined],
      ["ended", "codex:t1:reply:1", "error", "No quota"],
      ["idle", undefined, undefined, undefined],
    ],
  );
  await f.send("m2");
  const failures = f.transcripts().flatMap((report) =>
    report.state?.failure ?? []
  );
  assertEquals(
    failures.map(({ observations }) => observations.map((row) => row.message)),
    [["No quota"], []],
  );
  await f.adapter.stop();
});

Deno.test("a crash interrupts the running turn; the next send loads again", async () => {
  const f = await started();
  await f.send("m1");
  await f.native(user("m1"));
  await f.server.child.exit();
  await f.until(() => f.states().length === 4);
  const ended = f.activities().find(({ state }) => state === "ended");
  assertEquals([ended?.outcome, ended?.terminal?.runID], ["aborted", "m1"]);
  await f.send("m2");
  assertEquals(f.params("thread/resume").length, 2);
  await f.adapter.stop();
});

Deno.test("a created session exists only here until its first prompt", async () => {
  const f = await started();
  const create = () =>
    f.adapter.capabilities["sessions.create"]!.create!({
      workspace: { kind: "directory", path: "/w" },
      title: "Named",
      model: { provider: "openai", model: "m1" },
      idempotencyKey: "k",
    }, call);
  const { session } = await create();
  assertEquals([session.id as string, session.title], ["cdxv1-new", "Named"]);
  assertEquals(f.params("thread/start"), [{
    cwd: "/w",
    model: "m1",
    modelProvider: "openai",
  }]);
  const listed = await f.adapter.sessions.list({}, call);
  assertEquals(listed.items.map((item) => item.id), [session.id, id]);
  const found = await f.adapter.sessions.identities(
    { ids: [session.id] },
    call,
  );
  assertEquals(found.items.map((item) => item.id), [session.id]);
  assertEquals(
    (await f.adapter.messages.list({ id: session.id }, call)).items,
    [],
  );
  assertEquals(f.params("thread/turns/list"), []);
  await f.server.child.exit();
  await f.until(() => f.states().length === 4);
  assertEquals(
    f.observed.flatMap((event) =>
      event.kind === "sessions" ? event.value.remove ?? [] : []
    ),
    [session.id],
  );
  await f.adapter.stop();
});

Deno.test("opening a session reports a baseline without loading the thread", async () => {
  const f = await started({
    "thread/turns/list": () => ({
      data: [{
        id: "t0",
        status: "completed",
        completedAt: 9,
        items: [{ type: "userMessage", id: "u", clientId: "m0", content: [] }],
      }],
      nextCursor: null,
    }),
  });
  const live = f.adapter.capabilities["sessions.live"]!;
  await live.hold!({ ids: [id] }, call);
  await live.hold!({ ids: [id] }, call);
  const snapshots = f.transcripts().flatMap((report) => report.snapshot ?? []);
  assertEquals(
    snapshots.map(({ messages, complete }) => [messages[0].id, complete]),
    [["m0", true]],
  );
  const [activity] = f.activities();
  assertEquals([activity.state, activity.terminal?.terminal], ["idle", 9000]);
  assertEquals(f.params("thread/resume"), []);
  await f.adapter.stop();
});

Deno.test("a running turn is read from what was seen live", async () => {
  const f = await started();
  await f.send("m1");
  await f.native(user("m1"), ["item/started", {
    turnId: "t1",
    item: {
      type: "commandExecution",
      id: "c1",
      command: "ls",
      status: "inProgress",
    },
  }]);
  const { items } = await f.adapter.messages.list({ id }, call);
  assertEquals(items.map((item) => item.id), ["m1", "codex:t1:reply:1"]);
  assertEquals(items[1].parts[0].call?.status, "running");
  await f.adapter.stop();
});

Deno.test("native thread events change the session", async () => {
  const f = await started();
  await f.send("m1");
  await f.native(
    ["thread/settings/updated", {
      threadSettings: { model: "m9", modelProvider: "openai", effort: "high" },
    }],
    ["turn/plan/updated", {
      plan: [
        { step: "One", status: "completed" },
        { step: "Two", status: "inProgress" },
      ],
    }],
    ["thread/archived", {}],
  );
  const states = f.transcripts().flatMap((report) => report.state ?? []);
  assertEquals(states[0].selection?.model?.model, "m9");
  assertEquals(states[1].todos, [
    { content: "One", status: "completed" },
    { content: "Two", status: "in_progress" },
  ]);
  await f.native(["thread/reverted", {}], ["thread/deleted", {}]);
  assertEquals(f.transcripts().at(-1)?.invalid, {});
  const last = f.observed.at(-1);
  assertEquals(last?.kind === "sessions" && last.value.remove, [id]);
  await f.adapter.stop();
});

Deno.test("a child session appears when Codex starts one", async () => {
  const f = await started();
  await f.native(["thread/started", {
    thread: { id: "kid", cwd: "/w", parentThreadId: "th" },
  }]);
  const last = f.observed.at(-1);
  const [fact] = (last?.kind === "sessions" && last.value.upsert) || [];
  assertEquals([fact?.id as string, fact?.parentID], ["cdxv1-kid", id]);
  await f.adapter.stop();
});
