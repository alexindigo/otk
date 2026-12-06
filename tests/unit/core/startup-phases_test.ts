// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  startupDigestIdle,
  startupFramePhase,
  startupPhases,
} from "../../../core/startup-phases.ts";
import type { ProgressFacts, ServerFrame } from "@otk/protocol";

Deno.test("startup reports each phase only once against the process clock", () => {
  const rows: unknown[] = [];
  let now = 13.1;
  const mark = startupPhases(
    (_level, _message, data) => rows.push(data),
    () => now,
  );
  mark("bound");
  now = 31.8;
  mark("bound");
  mark("listening");
  assertEquals(rows, [{ phase: "bound", elapsedMs: 13 }, {
    phase: "listening",
    elapsedMs: 32,
  }]);
});

Deno.test("digest idle startup sample has actual ready progress and no queued work", () => {
  const report = (phase: string, queued: number) =>
    ({ phase, queued }) as ProgressFacts;
  assertEquals(startupDigestIdle([]), false);
  assertEquals(startupDigestIdle([report("enumerating", 0)]), false);
  assertEquals(
    startupDigestIdle([report("ready", 0), report("summaries", 1)]),
    false,
  );
  assertEquals(startupDigestIdle([report("ready", 0)]), true);
});

Deno.test("startup only counts a welcome or a populated read chunk", () => {
  const phase = (frame: unknown) => startupFramePhase(frame as ServerFrame);
  assertEquals(phase({ t: "ping" }), undefined);
  assertEquals(phase({ t: "welcome" }), "first-browser-welcome");
  assertEquals(
    phase({ t: "load.chunk", data: { kind: "session-list", items: [] } }),
    undefined,
  );
  assertEquals(
    phase({ t: "load.chunk", data: { kind: "session-list", items: [{}] } }),
    "first-session-list-chunk",
  );
  assertEquals(
    phase({ t: "load.chunk", data: { kind: "message-page", page: null } }),
    undefined,
  );
  assertEquals(
    phase({ t: "load.chunk", data: { kind: "message-page", page: {} } }),
    "first-transcript-chunk",
  );
  const answered = (kind: string, state = "complete") =>
    phase({
      t: "request.result",
      outcome: { ok: true, result: { load: { scope: { kind }, state } } },
    });
  assertEquals(answered("project-sessions"), "first-session-list-answered");
  assertEquals(answered("session-messages"), "first-transcript-answered");
  assertEquals(answered("session-messages", "loading"), undefined);
});
