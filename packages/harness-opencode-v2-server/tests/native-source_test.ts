// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { parseSourceRef, referenced, sourceAt } from "../native-source.ts";

Deno.test("nested sources retain their exact native location while projected sources omit the body", function testSourceLocations() {
  const path = "p:tool/c/child";
  const original = {
    role: "assistant",
    parts: [{
      id: "tool",
      kind: "tool",
      call: {
        callID: "call",
        children: [{
          callID: "child",
          source: { kind: "tool", preview: "test", revision: "current" },
        }],
      },
    }],
  };
  assertEquals(sourceAt(original, path), {
    kind: "tool",
    preview: "test",
    bytes: 4,
    truncated: false,
  });
  const projected = referenced(structuredClone(original), "message");
  const source = projected.parts[0].call.children[0].source as {
    ref?: string;
    preview?: string;
    revision: string;
  };
  assertEquals(source.preview, undefined);
  assertEquals(source.revision, "current");
  assertEquals(parseSourceRef(source.ref!), {
    origin: "message",
    id: "message",
    path,
  });
});
