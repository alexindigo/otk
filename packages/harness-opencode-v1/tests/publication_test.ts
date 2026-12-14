// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ReportPort } from "@otk/contract";
import { connectionPublication } from "../publication.ts";

Deno.test("connection publication ports permanently drop every publication after their own abort", () => {
  const calls: string[] = [], controller = new AbortController();
  const target: Parameters<typeof connectionPublication>[0] = {
    packet: () => calls.push("reset"),
    session: () => calls.push("upsert"),
  };
  const report: ReportPort = {
    open: () => ({ stream: "live" }),
    close() {},
    status: () => calls.push("status"),
    sessions: () => calls.push("sessions"),
    requests() {},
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
    sink.content("s", { op: "todo.set", items: [] });
    sink.heldContent?.("s", { op: "message.remove", messageID: "m" });
    sink.heldRepair?.("s", { kind: "message", messageID: "m" });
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
});
