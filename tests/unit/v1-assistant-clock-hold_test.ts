// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { request } from "../support/fixture-control.ts";
import { V1AssistantClockHold } from "../support/v1-assistant-clock-hold.ts";

const point = "/session/ses_A/message/msg_a";
const header = {
  type: "message.updated",
  properties: {
    info: {
      id: "msg_a",
      sessionID: "ses_A",
      role: "assistant",
      time: { completed: 42 },
    },
  },
};

function eventStream() {
  const lifetime = new AbortController();
  const frames: string[] = [];
  return {
    frames,
    close: () => lifetime.abort(),
    signal: lifetime.signal,
    enqueue: (wire: string) => {
      frames.push(wire);
    },
  };
}

Deno.test("V1 clock replay control requires an exact native session", () => {
  const params = {
    lease: "fixture-lease",
    action: "replay-assistant-clock",
    sessionID: "ses_A",
  };
  const control = (params: unknown) =>
    request({ v: 1, id: "replay", command: "scenario", params });
  assertEquals(control(params).params, params);
  assertThrows(() => control({ ...params, sessionID: undefined }));
  assertThrows(() => control({ ...params, sessionID: "opcv1-ses_A" }));
  assertThrows(() => control({ ...params, target: "revert" }));
});

Deno.test("V1 clock hold isolates its point, replays the native header once, and drains in order", async () => {
  const hold = new V1AssistantClockHold("ses_A");
  const stream = eventStream();
  const action = new AbortController();
  const first = new AbortController();
  const native = new Response("real second assistant point");
  const firstNative = Promise.withResolvers<Response>();
  const secondNative = Promise.withResolvers<Response>();
  const unexpected = () => {
    throw new Error("Unrelated GET was intercepted");
  };
  const rawHeader = `id: native-42\ndata:  ${JSON.stringify(header)}\n\n`;
  const laterPart = {
    type: "message.part.updated",
    properties: { part: { sessionID: "ses_A", messageID: "msg_a" } },
  };
  try {
    assertEquals(
      hold.parkPoint("GET", point, first.signal, unexpected),
      undefined,
    );
    assertEquals(
      hold.withholdFrame(
        {
          ...header,
          properties: {
            info: { ...header.properties.info, sessionID: "ses_B" },
          },
        },
        "B header",
        stream,
      ),
      false,
    );
    assertEquals(hold.withholdFrame(header, rawHeader, stream), false);
    stream.enqueue(rawHeader); // The proxy forwards the first header normally.
    for (const path of [point + "1", "/session/ses_B/message/msg_a"]) {
      assertEquals(
        hold.parkPoint("GET", path, first.signal, unexpected),
        undefined,
      );
    }
    assertEquals(
      hold.parkPoint("POST", point, first.signal, unexpected),
      undefined,
    );
    assertEquals(
      hold.withholdFrame(
        {
          type: "message.part.delta",
          properties: { sessionID: "ses_B", messageID: "msg_a" },
        },
        "B",
        stream,
      ),
      false,
    );
    assertEquals(
      hold.withholdFrame(
        {
          type: "message.part.delta",
          properties: { sessionID: "ses_A", messageID: "msg_other" },
        },
        "other",
        stream,
      ),
      false,
    );
    assert(hold.withholdFrame(laterPart, "later part", stream));
    assert(hold.withholdFrame(header, "later native header", stream));

    const firstPoint = hold.parkPoint(
      "GET",
      point,
      first.signal,
      () => firstNative.promise,
    );
    assert(firstPoint);
    assertEquals(hold.observe(), { entered: false, reads: 1, clockAborts: 0 });
    await assertRejects(
      () => hold.replay("ses_A", action.signal),
      Error,
      "not parked",
    );
    firstNative.resolve(new Response("real first assistant point"));
    await firstNative.promise;
    assertEquals(hold.observe(), { entered: true, reads: 1, clockAborts: 0 });
    await assertRejects(
      () => hold.replay("ses_B", action.signal),
      Error,
      "held session",
    );

    const replay = hold.replay("ses_A", action.signal);
    assertEquals(stream.frames, [rawHeader, rawHeader]);
    await assertRejects(
      () => hold.replay("ses_A", action.signal),
      Error,
      "already replayed",
    );
    const secondPoint = hold.parkPoint(
      "GET",
      point,
      action.signal,
      () => secondNative.promise,
    );
    assert(secondPoint);
    first.abort();
    assertEquals((await firstPoint).status, 503);
    secondNative.resolve(native);
    await replay;
    assertEquals(hold.observe(), { entered: true, reads: 2, clockAborts: 1 });
    hold.release();
    assertStrictEquals(await secondPoint, native);
    assertEquals(stream.frames, [
      rawHeader,
      rawHeader,
      "later part",
      "later native header",
    ]);
  } finally {
    hold.release();
  }
});

Deno.test("V1 clock replay cannot succeed on only one witness and stops on stream close", async () => {
  for (const witness of ["first-abort", "second-parked"]) {
    const hold = new V1AssistantClockHold("ses_A");
    const stream = eventStream();
    const first = new AbortController();
    const alive = new AbortController().signal;
    try {
      assertEquals(hold.withholdFrame(header, "original", stream), false);
      assert(hold.withholdFrame(header, "withheld", stream));
      const firstNative = Promise.resolve(new Response("first"));
      const firstPoint = hold.parkPoint(
        "GET",
        point,
        first.signal,
        () => firstNative,
      );
      await firstNative;
      const replay = hold.replay("ses_A", alive);
      const rejected = assertRejects(() => replay, DOMException);
      let secondPoint: Promise<Response> | undefined;
      if (witness === "first-abort") {
        first.abort();
        await firstPoint;
      } else {
        const secondNative = Promise.resolve(new Response("second"));
        secondPoint = hold.parkPoint("GET", point, alive, () => secondNative);
        await secondNative;
      }
      stream.close();
      await rejected;
      hold.release();
      assertEquals(stream.frames, ["original"]); // The replay, not a dead-stream drain.
      await firstPoint;
      await secondPoint;
    } finally {
      hold.release();
    }
  }
});
