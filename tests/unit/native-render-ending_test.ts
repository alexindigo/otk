// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { providerStreamError } from "../support/fake-llm.ts";
import {
  nativeRenderEndingControl,
  type NativeRenderEvent,
  type RenderEnding,
} from "../support/native-render-ending.ts";

const sessionID = "ses_fixture";
const messageID = "msg_fixture";
const delta = "A complete line.\nAn unfinished suffix";

const v1Delta: NativeRenderEvent = {
  type: "message.part.delta",
  properties: {
    sessionID,
    messageID,
    partID: "prt_fixture",
    field: "text",
    delta,
  },
};
const v2Delta: NativeRenderEvent = {
  type: "session.text.delta",
  data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta },
};

const v1: Record<RenderEnding, NativeRenderEvent> = {
  complete: {
    type: "message.updated",
    properties: {
      info: { sessionID, role: "assistant", time: { completed: 2 } },
    },
  },
  aborted: {
    type: "session.error",
    properties: { sessionID, error: { name: "MessageAbortedError" } },
  },
  error: {
    type: "session.error",
    properties: { sessionID, error: { name: "APIError" } },
  },
  delete: { type: "session.deleted", properties: { info: { id: sessionID } } },
  idle: {
    type: "session.status",
    properties: { sessionID, status: { type: "idle" } },
  },
};
const v2: Record<RenderEnding, NativeRenderEvent> = {
  complete: { type: "session.step.ended", data: { sessionID } },
  aborted: {
    type: "session.execution.interrupted",
    data: { sessionID, reason: "user" },
  },
  error: { type: "session.execution.failed", data: { sessionID } },
  delete: { type: "session.deleted", data: { sessionID } },
  idle: { type: "session.execution.succeeded", data: { sessionID } },
};

const v1PartEnd: NativeRenderEvent = {
  type: "message.part.updated",
  properties: { part: { sessionID, time: { end: 2 } } },
};
const v2PartEnd: NativeRenderEvent = {
  type: "session.text.ended",
  data: { sessionID, assistantMessageID: messageID, ordinal: 0 },
};

Deno.test("native render control observes deltas and forwards only one scoped ending", () => {
  for (
    const [record, deltaEvent, partEnd, partID] of [
      [v1, v1Delta, v1PartEnd, "prt_fixture"],
      [v2, v2Delta, v2PartEnd, `${messageID}:text:0`],
    ] as const
  ) {
    for (const [target, edge] of Object.entries(record)) {
      const control = nativeRenderEndingControl();
      assertThrows(() => control.arm(target));
      control.scope(sessionID);
      assertThrows(() => control.arm(target));
      assertEquals(control.drop(deltaEvent), false);
      const observed = control.observe().deltas[0];
      assertEquals([observed.delta, observed.messageID, observed.partID], [
        delta,
        messageID,
        partID,
      ]);
      control.arm(target);
      assertEquals(control.drop(partEnd), true);
      assertEquals(
        control.drop({
          type: "session.deleted",
          data: { sessionID: "ses_other" },
        }),
        false,
      );
      for (const other of Object.values(record).filter((e) => e !== edge)) {
        assertEquals(control.drop(other), true);
      }
      assertEquals(control.observe().terminal, undefined);
      assertEquals(control.drop(edge), false);
      assertEquals(control.observe().terminal?.type, edge.type);
      assertEquals(control.drop(edge), true);
      assertEquals(control.drop(record.complete), true);
      assertEquals(control.drop(deltaEvent), true);
      control.release();
      assertEquals(control.drop(partEnd), false);
    }
    const control = nativeRenderEndingControl();
    control.scope(sessionID);
    assertEquals(control.drop(deltaEvent), false);
    assertEquals(control.drop(partEnd), false);
    assertEquals(control.observe().earlyTerminal, partEnd.type);
    assertThrows(() => control.arm("idle"), Error, "already started settling");
  }
});

Deno.test("the held provider failure sends a single error frame with no finish", () => {
  const frame = new TextDecoder().decode(
    providerStreamError("Provider failed"),
  );
  assertEquals(
    frame,
    'data: {"error":{"message":"Provider failed","type":"invalid_request_error","code":"invalid_request"}}\n\n',
  );
});
