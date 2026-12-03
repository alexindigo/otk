// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { revealScrollItem } from "../components/scrollbar.ts";

Deno.test("scroll reveal scopes the target lookup and uses nearest alignment", () => {
  const calls: unknown[] = [];
  const viewport = {
    isConnected: false,
    querySelector(selector: string) {
      calls.push(selector);
      return selector === "[aria-selected=true]"
        ? { scrollIntoView: (options: unknown) => calls.push(options) }
        : null;
    },
  };
  revealScrollItem(viewport, "[aria-selected=true]");
  revealScrollItem(undefined, "[aria-selected=true]");
  assertEquals(calls, []);
  viewport.isConnected = true;
  revealScrollItem(viewport, "[aria-selected=true]");
  revealScrollItem(viewport, "[missing]");
  assertEquals(calls, [
    "[aria-selected=true]",
    { inline: "nearest", block: "nearest" },
    "[missing]",
  ]);
});
