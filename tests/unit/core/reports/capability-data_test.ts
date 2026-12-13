// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  commandInput,
  shellInput,
  submissionCorrelation,
} from "../../../../core/reports/capability-data.ts";

Deno.test("hosted submissions mint message addresses only when none was provided", function testSubmissionCorrelation() {
  const input = { sessionID: "fixture", command: "echo ready" };
  const minted = [
    submissionCorrelation(),
    commandInput({ ...input, arguments: "" }).correlation,
    shellInput(input).correlation,
  ];
  assert(minted.every(function valid(id) {
    return id.startsWith("msg");
  }));
  assertEquals(new Set(minted).size, 3);

  const messageID = "existing";
  assertEquals(submissionCorrelation(messageID), messageID);
  assertEquals(
    commandInput({ ...input, arguments: "", messageID }).correlation,
    messageID,
  );
  assertEquals(shellInput({ ...input, messageID }).correlation, messageID);
});
