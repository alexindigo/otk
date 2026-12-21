// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { latestTerminal } from "../terminal-evidence.ts";

Deno.test("terminal enrichment preserves live provenance and never attributes an old outcome to its successor", function testTerminalEvidence() {
  const old = {
    terminal: 20,
    runID: "first",
    terminalOrigin: "historical",
    outcome: "succeeded",
    legacyAcknowledgement: { terminal: 20, runID: "first" },
  } as const;
  const live = latestTerminal(old, {
    terminal: 20,
    runID: "first",
    terminalOrigin: "live",
  });
  assertEquals(live.outcome, "succeeded");
  assertEquals(live.terminalObservedLive, true);
  assertEquals(live.legacyAcknowledgement, null);
  assertEquals(latestTerminal(live, { terminal: 21, runID: "second" }), {
    terminal: 21,
    runID: "second",
    outcome: undefined,
    terminalObservedLive: false,
    legacyAcknowledgement: null,
  });
});
