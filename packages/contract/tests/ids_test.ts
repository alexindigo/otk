// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  isSessionID,
  sessionIDQualifier as protocolQualifier,
} from "@otk/protocol";
import { sessionIDQualifier } from "@otk/contract";

Deno.test("session ID grammar agrees with the protocol", function testSessionIDGrammar() {
  assertEquals(sessionIDQualifier, protocolQualifier);
  const regex = new RegExp(`^${sessionIDQualifier}[A-Za-z0-9_-]+$`);
  for (const value of ["abcv1-x", "xyzv12-X_y-z", "abcv0--"]) {
    assertEquals(isSessionID(value), true, value);
    assertEquals(regex.test(value), isSessionID(value), value);
  }
  for (
    const value of [
      "",
      "legacy",
      "abv1-x",
      "abcdv1-x",
      "ABCv1-x",
      "abcv-x",
      "abcv1-",
      " abcv1-x",
      "abcv1-x.y",
      "abcv1-x/y",
    ]
  ) {
    assertEquals(isSessionID(value), false, value);
    assertEquals(regex.test(value), isSessionID(value), value);
  }
});
