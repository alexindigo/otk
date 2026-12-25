// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { RequestsReport } from "@otk/contract";
import { AdapterFailure } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import type { ObjectValue } from "../values.ts";
import { call, fixture, threadReplies } from "./fixture.ts";

const id = ids.encode("th");
const commandMethod = "item/commandExecution/requestApproval";
const command = {
  threadId: "th",
  turnId: "t1",
  itemId: "c1",
  kind: "command",
  command: "ls",
  availableDecisions: ["accept", "cancel"],
};

async function running() {
  const f = fixture(threadReplies());
  await f.start();
  const ports = f.adapter.capabilities;
  await ports.prompt!.send!({
    id,
    correlation: "m1",
    parts: [{ kind: "text", text: "x" }],
  }, call);
  const reports = () =>
    f.observed.flatMap((event): RequestsReport[] =>
      event.kind === "requests" ? [event.value] : []
    );
  return {
    ...f,
    reports,
    permissions: ports.permissions!,
    questions: ports.questions!,
    /** Ask as Codex does, and return once the request is shown. */
    async ask(native: number, method: string, params: ObjectValue) {
      const before = reports().length;
      const reply = f.server.child.ask(native, method, params);
      await f.until(() => reports().length > before);
      return { reply, request: reports().at(-1)!.upsert![0] };
    },
  };
}

Deno.test("an approval waits for the person and carries the native answer", async () => {
  const f = await running();
  const { reply, request } = await f.ask(0, commandMethod, command);
  assertEquals(
    (await f.permissions.list!({ id }, call)).items,
    [request],
  );
  assertEquals((await f.questions.list!({ id }, call)).items, []);
  const requestID = request.id;
  await assertRejects(
    () => f.permissions.reply!({ requestID, optionId: "decline" }, call),
    AdapterFailure,
  );
  await f.permissions.reply!({ requestID, optionId: "accept" }, call);
  assertEquals((await reply).result, { decision: "accept" });
  assertEquals(f.reports().at(-1), {
    stream: "stream",
    session: id,
    remove: [requestID],
  });
  await assertRejects(
    () => f.permissions.reply!({ requestID, optionId: "accept" }, call),
    AdapterFailure,
    "no longer pending",
  );
  await f.adapter.stop();
});

Deno.test("a file approval shows the patch of its item", async () => {
  const f = await running();
  await f.native(["item/started", {
    turnId: "t1",
    item: {
      type: "fileChange",
      id: "p1",
      status: "inProgress",
      changes: [{ path: "/w/a", kind: { type: "add" }, diff: "x\n" }],
    },
  }]);
  const { request } = await f.ask(0, "item/fileChange/requestApproval", {
    ...command,
    itemId: "p1",
  });
  const { detail } = request;
  assertEquals(
    detail?.kind === "edit" && detail.files.map((file) => file.path),
    ["/w/a"],
  );
  await f.adapter.stop();
});

Deno.test("a question is answered by native question ID", async () => {
  const f = await running();
  const { reply, request } = await f.ask(0, "item/tool/requestUserInput", {
    threadId: "th",
    turnId: "t1",
    itemId: "q1",
    isBlocking: false,
    questions: [{
      id: "color",
      question: "Which?",
      options: [{ label: "Red" }],
    }],
  });
  assertEquals((await f.questions.list!({ id }, call)).items, [request]);
  await f.questions.answer!(
    { requestID: request.id, answers: [["Red"]] },
    call,
  );
  assertEquals((await reply).result, {
    answers: { color: { answers: ["Red"] } },
  });
  await f.adapter.stop();
});

Deno.test("a request settled in Codex disappears without an answer from OTK", async () => {
  const f = await running();
  const first = await f.ask(0, commandMethod, command);
  await f.ask(1, commandMethod, { ...command, itemId: "c2" });
  await f.native(["serverRequest/resolved", { requestId: 0 }]);
  assertEquals((await first.reply).result, undefined);
  assertEquals(
    (await f.permissions.list!({ id }, call)).items.map((row) => row.toolCall),
    ["c2"],
  );
  await f.adapter.stop();
});

Deno.test("a turn that ends takes its own requests with it", async () => {
  const f = await running();
  const { request } = await f.ask(0, commandMethod, command);
  await f.ask(1, commandMethod, { ...command, turnId: "other", itemId: "c2" });
  await f.native(["turn/completed", {
    turn: { id: "t1", status: "interrupted" },
  }]);
  assertEquals(f.reports().at(-1)?.remove, [request.id]);
  assertEquals(
    (await f.permissions.list!({ id }, call)).items.map((row) => row.toolCall),
    ["c2"],
  );
  // The request goes first: an ended session never still waits for a person.
  const order = f.observed.map((event) =>
    event.kind === "requests" && event.value.remove
      ? "request"
      : event.kind === "sessions" &&
          event.value.activity?.some((fact) => fact.state === "ended")
      ? "ended"
      : ""
  ).filter(Boolean);
  assertEquals(order, ["request", "ended"]);
  await f.native(["thread/closed", {}]);
  assertEquals((await f.permissions.list!({ id }, call)).items, []);
  await f.adapter.stop();
});

Deno.test("approvals of a dead child are removed and cannot be answered", async () => {
  const f = await running();
  const { request } = await f.ask(0, commandMethod, command);
  await f.server.child.exit();
  await f.until(() => f.server.children.length === 2);
  assertEquals((await f.permissions.list!({ id }, call)).items, []);
  assertEquals(
    f.reports().at(-1)?.remove,
    [request.id],
  );
  await f.until(() => f.states().at(-1) === "connected");
  // The new child counts from zero again; its request is another one.
  const next = await f.ask(0, commandMethod, command);
  assertEquals(next.request.id === request.id, false);
  await f.adapter.stop();
});

Deno.test("requests OTK does not know are refused, never granted", async () => {
  const f = await running();
  for (const method of ["item/tool/call", "somethingNew/requestApproval"]) {
    const reply = await f.server.child.ask(method, method, command);
    assertEquals([reply.result, (reply.error as { code: number }).code], [
      undefined,
      -32601,
    ]);
  }
  assertEquals(f.reports(), []);
  await f.adapter.stop();
});

Deno.test("an answer that was called off is not sent", async () => {
  const f = await running();
  const { request } = await f.ask(0, commandMethod, command);
  await assertRejects(() =>
    f.permissions.reply!({ requestID: request.id, optionId: "accept" }, {
      ...call,
      operation: {
        beforeEffect: () => Promise.reject(new Error("fenced")),
        checkpoint: () => Promise.resolve(),
        progress() {},
        wait: ({ until }) => until,
        intent: "one",
      },
    })
  );
  assertEquals((await f.permissions.list!({ id }, call)).items, [request]);
  await f.adapter.stop();
});
