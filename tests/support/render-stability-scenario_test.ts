// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { type Json, profiles, request } from "./fixture-control.ts";
import { appendUtf8 } from "./render-stability-utf8.ts";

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
    ...["complete", "aborted", "error", "idle", "delete"].map((target) => ({
      action: "render-end",
      target,
    })),
  ];
  for (const params of valid) {
    assertEquals(control(params).params, { lease: "proof", ...params });
  }
  assertThrows(() => control({ action: "render-step" }));
  assertThrows(() => control({ action: "render-start", target: "complete" }));
  assertThrows(() => control({ action: "render-end", target: "release" }));
  assertThrows(() => control({ action: "hold", text: "unexpected" }));
  assertThrows(() => control({ action: "hold", target: "delete" }));
});
