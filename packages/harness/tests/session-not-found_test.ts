// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  isSessionNotFound,
  markSessionNotFound,
} from "../session-not-found.ts";

Deno.test("a marked session-not-found is found through its wrapping causes", () => {
  const native = markSessionNotFound(new Error("native 404"));
  assertEquals(isSessionNotFound(native), true);
  assertEquals(
    isSessionNotFound(
      new Error("routed", { cause: new Error("x", { cause: native }) }),
    ),
    true,
  );
});

Deno.test("an unmarked failure is not a missing session", () => {
  assertEquals(isSessionNotFound(new Error("message 404")), false);
  assertEquals(isSessionNotFound(undefined), false);
  assertEquals(isSessionNotFound("session"), false);
});
