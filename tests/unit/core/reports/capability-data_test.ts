// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import {
  commandInput,
  omitUndefined,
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

Deno.test("page normalization retains clean parser output while removing absent fields", function testNormalizedPageIdentity() {
  const blocks = [{ b: "heading", level: 1 }];
  const part = { blocks, pending: undefined };
  const clean = omitUndefined({ items: [part] }, { preserveIdentity: true });
  assertNotStrictEquals(clean.items[0], part);
  assertStrictEquals(clean.items[0].blocks, blocks);
  assertEquals(Object.hasOwn(clean.items[0], "pending"), false);
  assertNotStrictEquals(omitUndefined(part).blocks, blocks);
});
