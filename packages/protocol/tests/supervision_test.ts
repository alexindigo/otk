// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  enrichHistoricalTerminal,
  historicalTerminalDelta,
  latestTerminal,
  type TerminalEvidence,
} from "../supervision.ts";

Deno.test("history fills missing evidence without reversing a keyed verdict", function preserveKeyedTerminalVerdict() {
  const history = {
    terminal: 10,
    runID: "run",
    legacyAcknowledgement: { terminal: 10, runID: "run" },
  };
  const ambiguity = { ...history, legacyAcknowledgement: null };
  assertEquals(
    enrichHistoricalTerminal(ambiguity, history).legacyAcknowledgement,
    null,
  );
  assertEquals(historicalTerminalDelta(ambiguity, history), undefined);
  assertEquals(
    historicalTerminalDelta(undefined, history)?.legacyAcknowledgement,
    history.legacyAcknowledgement,
  );
  assertEquals(
    enrichHistoricalTerminal(undefined, history).legacyAcknowledgement,
    history.legacyAcknowledgement,
  );
  assertEquals(
    enrichHistoricalTerminal(ambiguity, { ...history, runID: "other" }).runID,
    "run",
  );
  assertEquals(
    enrichHistoricalTerminal(ambiguity, { terminal: 11, runID: "successor" })
      .terminal,
    11,
  );
});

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
