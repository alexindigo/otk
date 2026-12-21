// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ReportPort } from "@otk/contract";
import { mapMessage, mapPart } from "../map.ts";
import { connectionPublication } from "../publication.ts";
import { messageChange, partChange } from "../transcript-facts.ts";
import type { RawPart } from "../types.ts";

Deno.test("connection publication ports permanently drop every publication after their own abort", () => {
  const calls: string[] = [], requests: string[][] = [];
  const controller = new AbortController();
  const target: Parameters<typeof connectionPublication>[0] = {
    packet: () => calls.push("reset"),
    session: () => calls.push("upsert"),
  };
  const report: ReportPort = {
    open: () => ({ stream: "live" }),
    close() {},
    status: () => calls.push("status"),
    sessions: () => calls.push("sessions"),
    requests: ({ remove }) => requests.push(remove ?? []),
    transcript: () => calls.push("transcript"),
    projects() {},
  };
  function activeStream() {
    return "live";
  }
  const old = connectionPublication(
    target,
    report,
    activeStream,
    controller.signal,
  );
  const publish = (sink: ReturnType<typeof connectionPublication>) => {
    sink.connection("connected");
    sink.packet([]);
    sink.remove("s");
    sink.session({
      id: "s",
      projectID: "p",
      directory: "/p",
      title: "s",
      archived: false,
      status: "idle",
      timeCreated: 1,
      timeUpdated: 1,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    sink.transcript("s", { state: { todos: [] } });
    sink.transcript("s", { remove: { messages: ["m"] } });
    sink.transcript("s", { invalid: { kind: "edit", from: "m" } });
    sink.requests("s", { view: "question", remove: ["question"] });
    sink.bootstrapComplete();
    sink.transcript("s", { invalid: { kind: "compaction" } });
    sink.error({
      code: "inventory",
      message: "Safe inventory failure",
    });
  };
  publish(old);
  assertEquals(calls.length, 10);
  controller.abort();
  const replacement = connectionPublication(
    target,
    report,
    activeStream,
    new AbortController().signal,
  );
  publish(old);
  assertEquals(calls.length, 10);
  publish(replacement);
  assertEquals(calls.length, 20);
  publish(old);
  assertEquals(calls.length, 20);
  assertEquals(requests, [["question"], ["question"]]);
});

Deno.test("V1 reports untimed native text as final and keeps the message clock", function testNativePartPublication() {
  const raw = {
    id: "body",
    sessionID: "session",
    messageID: "reply",
    type: "text",
    text: "Native reply",
  } satisfies RawPart;
  const key = { message: "reply", part: "body" };
  const change = partChange(raw.messageID, mapPart(raw), raw, 15);
  assertEquals(change.final, [{ key, text: raw.text, kind: "text" }]);
  assertEquals(change.clocks, [{ message: "reply", lastOutput: 15 }]);
  assertEquals(change.upsert?.parts?.[0].part.text, raw.text);
  const open = { ...raw, time: { start: 10 } };
  assertEquals(
    partChange(open.messageID, mapPart(open), open).final,
    undefined,
  );
});

Deno.test("V1 reports native text with its message fact", function testNativeMessagePublication() {
  const raw: RawPart = {
    id: "part",
    sessionID: "session",
    messageID: "m",
    type: "text",
    text: "Native prompt",
  };
  const message = mapMessage({
    id: raw.messageID,
    sessionID: raw.sessionID,
    time: { created: 1 },
    role: "user",
  }, [raw]);
  const [fact] = messageChange(message, [raw]).upsert!.messages!;
  assertEquals(fact.id, raw.messageID);
  assertEquals(fact.parts[0].text, raw.text);
});
