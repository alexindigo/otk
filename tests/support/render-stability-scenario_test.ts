// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { type Json, profiles, request } from "./fixture-control.ts";
import { appendUtf8 } from "./render-stability-utf8.ts";
import { publishesExactTail } from "./render-stability-wire.ts";

Deno.test("render fixture byte steps forward whole scalars without changing raw text", () => {
  const text = "\uFEFFé中😀\r\nlast";
  const deltas: string[] = [];
  appendUtf8(text, (delta) => deltas.push(delta));
  assertEquals(deltas, [...text]);
});

Deno.test("fixture controller admits only the fields for each render control", () => {
  assertEquals(profiles["contract-messages-render-stability"], "neutral");
  const control = (params: Record<string, Json>) =>
    request({
      v: 1,
      id: "proof",
      command: "scenario",
      params: { lease: "proof", ...params },
    });
  const valid: Record<string, Json>[] = [
    { action: "render-start" },
    { action: "render-step", text: "complete\npartial" },
    ...["complete", "aborted", "error", "idle", "delete", "owner-loss"].map(
      (target) => ({ action: "render-end", target }),
    ),
  ];
  for (const params of valid) {
    assertEquals(control(params).params, { lease: "proof", ...params });
  }
  assertThrows(() => control({ action: "render-step" }));
  assertThrows(() => control({ action: "render-start", target: "complete" }));
  assertThrows(() => control({ action: "render-end", target: "release" }));
  assertThrows(() =>
    control({ action: "render-end", target: "owner-loss", text: "injected" })
  );
  assertThrows(() => control({ action: "hold", text: "unexpected" }));
  assertThrows(() => control({ action: "hold", target: "delete" }));
});

Deno.test("owner-loss wire proof requires the exact tail on the numbered same part", () => {
  const expected = {
    sessionID: "session",
    messageID: "reply",
    partID: "text",
    text: "Only this tail 😀.",
  };
  const pending = { from: 1, text: expected.text };
  const update = {
    messageID: expected.messageID,
    partID: expected.partID,
    op: "part.blocks",
    blocks: [],
    pending,
  };
  const frame = {
    t: "content",
    sessionID: expected.sessionID,
    clock: { epoch: "same-owner", seq: 7 },
    event: update,
  };
  const blocks = [{
    b: "paragraph",
    inline: [
      { i: "text", text: "Only this " },
      { i: "text", text: "tail 😀." },
    ],
  }];
  const check = (candidate: Parameters<typeof publishesExactTail>[0]) =>
    publishesExactTail(candidate, expected);
  assertEquals(check(frame), true);
  assertEquals(
    check({
      ...frame,
      event: {
        op: "part.upsert",
        messageID: expected.messageID,
        part: { kind: "text", id: expected.partID, blocks },
      },
    }),
    true,
  );
  for (
    const rejected of [
      { ...frame, t: "load.chunk" },
      { ...frame, t: "request.result" },
      { ...frame, sessionID: "another-session" },
      { ...frame, clock: undefined },
      { ...frame, clock: { ...frame.clock, seq: 0 } },
      { ...frame, event: { ...update, messageID: "another-reply" } },
      { ...frame, event: { ...update, partID: "another-text" } },
      {
        ...frame,
        event: {
          ...update,
          pending: { ...pending, text: `${expected.text} extra` },
        },
      },
      {
        ...frame,
        event: { op: "message.upsert", message: { terminal: true, blocks } },
      },
    ]
  ) assertEquals(check(rejected), false);
});
