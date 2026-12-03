// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { checksAnsweredQuestionInWorkLog } from "../support/visual-answered-driver.ts";

Deno.test("the native answered scene checks Work log in both renderings", function nativeWorkLogPose() {
  assertEquals(checksAnsweredQuestionInWorkLog(true, false), true);
  assertEquals(checksAnsweredQuestionInWorkLog(true, true), true);
});

Deno.test("the legacy answered scene keeps Work log as a fallback", function legacyWorkLogFallback() {
  assertEquals(checksAnsweredQuestionInWorkLog(false, false), true);
  assertEquals(checksAnsweredQuestionInWorkLog(false, true), false);
});
