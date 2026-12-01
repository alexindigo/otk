// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { latestTerminal, type TerminalEvidence } from "../supervision.ts";

Deno.test("terminal evidence keeps a live witness across repeated history enrichment", () => {
  const live: TerminalEvidence = { terminal: 10, terminalOrigin: "live" };
  const replay: TerminalEvidence = {
    terminal: 10,
    runID: "run",
    outcome: "succeeded",
    terminalOrigin: "historical",
    legacyAcknowledgement: { terminal: 10, runID: "run" },
  };
  const merged = latestTerminal(live, replay);
  assertEquals(merged.terminalOrigin, "historical");
  assertEquals(merged.runID, "run");
  assertEquals(merged.outcome, "succeeded");
  assertEquals(merged.legacyAcknowledgement, null);
  assertEquals(latestTerminal(merged, replay).legacyAcknowledgement, null);
  const successor = {
    ...replay,
    runID: "successor",
    legacyAcknowledgement: { terminal: 10, runID: "successor" },
  };
  assertEquals(
    latestTerminal(merged, successor).legacyAcknowledgement,
    successor.legacyAcknowledgement,
  );
});
