// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { composerTerminalState } from "../components/prompt/terminal-state.ts";

Deno.test("composer terminal highlights idle and running owners independently of visibility", () => {
  assertEquals(composerTerminalState(undefined), {
    present: false,
    hint: undefined,
  });
  assertEquals(composerTerminalState({ count: 0, running: 0 }), {
    present: false,
    hint: undefined,
  });
  assertEquals(composerTerminalState({ count: 1, running: 0 }), {
    present: true,
    hint: "Terminal open",
  });
  assertEquals(composerTerminalState({ count: 2, running: 1 }), {
    present: true,
    hint: "Terminal: running",
  });
});
