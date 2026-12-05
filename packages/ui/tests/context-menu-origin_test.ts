// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { contextMenuOrigin } from "../components/context-target.ts";

Deno.test("a context menu anchors to the nearest element that owns its target", () => {
  const owners = new Set(["code", "article"]);
  const owns = (node: string) => owners.has(node);
  // Clicked text inside a prompt bubble: the message row owns the target.
  assertEquals(
    contextMenuOrigin(["span", "p", "bubble", "article", "list"], owns),
    "article",
  );
  // A nested owner (inline code) is the more specific target.
  assertEquals(
    contextMenuOrigin(["text", "code", "p", "article"], owns),
    "code",
  );
  // Nothing declares a target: the clicked node, as before.
  assertEquals(contextMenuOrigin(["span", "div"], owns), "span");
  assertEquals(contextMenuOrigin([], owns), undefined);
});
