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

Deno.test("a first streamed revert clear starts a new authority cut", function testFirstClear() {
  const boundary = new ReportedRevertBoundary();
  const session = "fake-clear" as SessionID;
  assertEquals(boundary.observe(session, undefined, "stream", true), true);
  assertEquals(boundary.observe(session, undefined, "stream", true), false);
});

Deno.test("a held pull neither records nor masks the next streamed transition", function testHeldPull() {
  const boundary = new ReportedRevertBoundary();
  const session = "fake-held" as SessionID;
  const stage = { boundaryID: "prompt", messageIDs: ["reply"], files: [] };
  assertEquals(boundary.observe(session, stage, "pull", true), false);
  assertEquals(boundary.observe(session, stage, "stream", true), true);
  assertEquals(boundary.observe(session, stage, "pull", true), false);
  assertEquals(boundary.observe(session, undefined, "stream", true), true);
});

Deno.test("a clear after a streamed stage is a transition even after an earlier clear", function testStageThenClear() {
  const boundary = new ReportedRevertBoundary();
  const session = "fake-cycle" as SessionID;
  assertEquals(boundary.observe(session, undefined, "stream", true), true);
  boundary.staged(session, "prompt");
  assertEquals(boundary.observe(session, undefined, "stream", true), true);
  boundary.staged(session, "prompt");
  boundary.staged(session, "prompt");
  assertEquals(boundary.observe(session, undefined, "stream", true), true);
});
