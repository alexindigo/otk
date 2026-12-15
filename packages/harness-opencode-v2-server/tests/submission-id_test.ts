// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { nativeSubmissionID } from "../submission-id.ts";

Deno.test("V2 submission correlations have a repeatable native message identity", async function testSubmissionID() {
  assertEquals(await nativeSubmissionID("msg_existing"), "msg_existing");
  const id = await nativeSubmissionID("opaque:one");
  assert(id.startsWith("msg_"));
  assertEquals(await nativeSubmissionID("opaque:one"), id);
  assertEquals(await nativeSubmissionID(id), id);
  assertNotEquals(await nativeSubmissionID("opaque:two"), id);
});
