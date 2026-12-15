// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { NativeMessage } from "../messages.ts";
import { readNativeScalars } from "../native-scalars.ts";

Deno.test("V1 API scalars keep the real prompt, native selection and revert scope across pages", async function testSparseNativeScalars() {
  const sessionID = "s";
  function user(
    id: string,
    created: number,
    agent: string,
    synthetic = false,
  ): NativeMessage {
    return {
      info: {
        id,
        sessionID,
        role: "user",
        agent,
        time: { created },
        model: {
          providerID: "p",
          modelID: "m",
          variant: agent === "plan" ? "low" : "high",
        },
      },
      parts: [{
        id: `${id}-part`,
        sessionID,
        messageID: id,
        type: "text",
        text: "prompt",
        synthetic,
      }],
    };
  }
  const anchor = user("m1", 1, "plan");
  const reply: NativeMessage = {
    info: {
      id: "m2",
      sessionID,
      role: "assistant",
      agent: "plan",
      parentID: "m1",
      time: { created: 2, completed: 3 },
    },
    parts: [],
  };
  const handoff = user("m3", 3, "build", true);
  const reverted = user("m4", 4, "review");
  const before: (string | undefined)[] = [];
  const signal = new AbortController().signal;
  const result = await readNativeScalars(
    {
      page(id, limit, cursor, directory, owned) {
        assertEquals([id, limit, directory, owned], [
          "opcv1-s",
          2,
          undefined,
          signal,
        ]);
        before.push(cursor);
        return Promise.resolve(
          cursor
            ? { items: [anchor, reply] }
            : { items: [handoff, reverted], next: "older" },
        );
      },
    },
    "opcv1-s",
    ["m1"],
    signal,
    2,
    "m4",
  );
  assertEquals(before, [undefined, "older"]);
  assertEquals(result.cutoffCreated, 4);
  assertEquals(result.prompt, {
    id: "m1",
    agent: "build",
    model: { provider: "p", model: "m" },
    variant: "high",
  });
  assertEquals(result.boundaries, [{
    turnID: "m1",
    firstID: "m2",
    lastID: "m2",
    complete: true,
  }]);
});
