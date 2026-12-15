// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ReplyOutput } from "../reply-output.ts";

Deno.test("V1 reply output is native, keyed, and forgets removed parts", function testReplyOutput() {
  const output = new ReplyOutput();
  output.open("s", "m");
  output.observe("other", "m", "p", 150, 140);
  assertEquals(output.time("s", "m"), undefined);
  output.observe("s", "m", "p", 130, 120);
  output.observe("s", "m", "second", 141, 115);
  output.open("s", "m"); // Repeat native headers are not new replies.
  assertEquals(output.time("s", "m"), 141);
  assertEquals(output.end("s", "m"), 120);
  output.release("s", "m", "p");
  assertEquals(output.end("s", "m"), 115);
  output.release("s", "m");
  assertEquals(output.time("s", "m"), undefined);
});
