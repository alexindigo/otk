// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { ReportedRevertBoundary } from "../../../../core/reports/revert-boundary.ts";

Deno.test("an already-observed API revert is not invalidated again by its delayed stage event", function testDuplicateBoundary() {
  const boundary = new ReportedRevertBoundary();
  const session = "fake-a" as SessionID;
  const stage = { boundaryID: "prompt", messageIDs: ["reply"], files: [] };
  assertEquals(boundary.observe(session, undefined, "pull", false), false);
  assertEquals(boundary.observe(session, stage, "pull", false), true);
  assertEquals(boundary.observe(session, { ...stage }, "stream", true), false);
  assertEquals(boundary.observe(session, undefined, "pull", true), false);
  assertEquals(boundary.observe(session, undefined, "stream", true), true);
  boundary.release(session);
  assertEquals(boundary.observe(session, undefined, "pull", false), false);
  boundary.release();
  assertEquals(boundary.observe(session, stage, "stream", true), true);
});
