// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { forkTurn } from "../actions.ts";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import { turnView } from "../messages.ts";
import { CodexError } from "../rpc.ts";
import { call, fixture, threadReplies } from "./fixture.ts";
import type { Reply } from "./server.ts";

const id = ids.encode("th");
const prompt = (clientId: string) => ({
  type: "userMessage",
  id: `u-${clientId}`,
  clientId,
  content: [],
});
const answer = { type: "agentMessage", id: "a1", text: "Done" };
const turn = (turnID: string, ...items: unknown[]) => ({
  id: turnID,
  status: "completed",
  startedAt: 1,
  completedAt: 2,
  items,
});

async function started(extra: Record<string, Reply> = {}) {
  const f = fixture(threadReplies({
    "thread/archive": () => ({}),
    "thread/unarchive": () => ({}),
    "thread/delete": () => ({}),
    "thread/compact/start": () => ({}),
    "thread/fork": () => ({
      thread: { id: "fork", cwd: "/w", preview: "First prompt" },
      model: "m1",
      modelProvider: "openai",
    }),
    "thread/turns/list": () => ({
      data: [
        turn("t2", prompt("m2"), answer, prompt("m3"), answer),
        turn("t1", prompt("m1"), answer),
      ],
      nextCursor: null,
    }),
    ...extra,
  }));
  await f.start();
  const { capabilities } = f.adapter;
  return {
    ...f,
    actions: capabilities["sessions.actions"]!,
    send: () =>
      capabilities.prompt!.send!({
        id,
        correlation: "m9",
        parts: [{ kind: "text", text: "x" }],
      }, call),
    params: (method: string) =>
      f.server.received.filter((frame) => frame.method === method)
        .map((frame) => frame.params),
    removed: () =>
      f.observed.flatMap((event) =>
        event.kind === "sessions" ? event.value.remove ?? [] : []
      ),
  };
}

Deno.test("rename and archive change the session without loading it", async () => {
  const f = await started();
  const renamed = await f.actions.rename!({ id, title: "New" }, call);
  assertEquals(renamed.session.title, "New");
  assertEquals(f.params("thread/name/set"), [{ threadId: "th", name: "New" }]);
  const archive = async (archived: boolean) =>
    (await f.actions.archive!({ id, archived }, call)).session.archived;
  assertEquals([await archive(true), await archive(false)], [true, false]);
  assertEquals(f.server.methods().includes("thread/resume"), false);
  await f.adapter.stop();
});

Deno.test("a deleted session is removed, with its children", async () => {
  const f = await started({
    "thread/delete": async (_params, child) => {
      await child.notify("thread/deleted", { threadId: "child" });
      return {};
    },
  });
  await f.actions.remove!({ id }, call);
  assertEquals(f.removed(), [ids.encode("child"), id]);
  await f.adapter.stop();
});

Deno.test("a session that a fork needs stays, and says why", async () => {
  const f = await started({
    "thread/delete": () => {
      throw new CodexError(
        -32600,
        "cannot delete thread th: forked history still references it",
      );
    },
  });
  await assertRejects(
    () => f.actions.remove!({ id }, call),
    AdapterFailure,
    "Delete the fork first",
  );
  assertEquals(f.removed(), []);
  await f.adapter.stop();
});

Deno.test("deleting what is already gone succeeds", async () => {
  const f = await started({
    "thread/delete": () => {
      throw new CodexError(-32600, "thread not found: th");
    },
  });
  await f.actions.remove!({ id }, call);
  assertEquals(f.removed(), [id]);
  await f.adapter.stop();
});

Deno.test("a fork ends at the chosen finished turn", async () => {
  const f = await started();
  const { session } = await f.actions.fork!(
    { id, through: "codex:t1:reply:1" },
    call,
  );
  assertEquals(session.id, ids.encode("fork"));
  await f.actions.fork!({ id }, call);
  assertEquals(f.params("thread/fork"), [
    { threadId: "th", excludeTurns: true, lastTurnId: "t1" },
    { threadId: "th", excludeTurns: true },
  ]);
  await f.adapter.stop();
});

Deno.test("a point inside a turn is refused, not moved", async () => {
  const f = await started();
  for (const through of ["m1", "codex:t2:reply:1", "gone"]) {
    await assertRejects(
      () => f.actions.fork!({ id, through }, call),
      AdapterFailure,
    );
  }
  assertEquals(f.params("thread/fork"), []);
  const running = turnView({ ...turn("t3", prompt("m4")), status: "" }, 0)!;
  assertThrows(() => forkTurn("th", running, "m4"), AdapterFailure);
  await f.adapter.stop();
});

Deno.test("compacting loads the thread and shows as a running turn", async () => {
  const f = await started();
  await f.actions.compact!({ id, model: { model: "m1" } }, call);
  assertEquals(f.server.methods().slice(-2), [
    "thread/resume",
    "thread/compact/start",
  ]);
  await f.native(
    ["turn/started", { turn: { id: "t3", status: "inProgress" } }],
    ["item/started", {
      turnId: "t3",
      item: { type: "contextCompaction", id: "x1" },
      startedAtMs: 5,
    }],
  );
  assertEquals(f.activities().at(-1)?.state, "busy");
  const message = f.transcripts().at(-1)?.upsert?.messages?.at(-1);
  assertEquals([message?.role, message?.origin], ["context", "compaction"]);
  await f.adapter.stop();
});

Deno.test("work in progress is not dropped by compacting or archiving", async () => {
  const f = await started();
  await f.send();
  await assertRejects(
    () => f.actions.compact!({ id, model: { model: "m1" } }, call),
    AdapterFailure,
    "Codex is working",
  );
  await assertRejects(
    () => f.actions.archive!({ id, archived: true }, call),
    AdapterFailure,
    "Codex is working",
  );
  assertEquals([
    f.params("thread/compact/start"),
    f.params("thread/archive"),
  ], [[], []]);
  await f.adapter.stop();
});

Deno.test("a session without a prompt cannot be forked yet", async () => {
  const f = await started();
  const { session } = await f.adapter.capabilities["sessions.create"]!.create!({
    workspace: { kind: "directory", path: "/w" },
    idempotencyKey: "one",
  }, call);
  await assertRejects(
    () => f.actions.fork!({ id: session.id }, call),
    AdapterFailure,
    "nothing to fork",
  );
  await f.adapter.stop();
});
