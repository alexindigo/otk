// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  stopHelp,
  submitControlHelp,
} from "../components/prompt/composer-rules.ts";

Deno.test("stopHelp shows the mapped shortcut and armed confirmation", () => {
  assertEquals(
    stopHelp(false, "Again", "Current reply", "Escape"),
    "Current reply Press Escape twice to interrupt.",
  );
  assertEquals(stopHelp(true, "Again", "Current reply", "Escape"), "Again");
  assertEquals(stopHelp(false, "Again", "Current reply"), "Current reply");
});

Deno.test("submitControlHelp preserves armed and command feedback independently of the face", () => {
  assertEquals(submitControlHelp(false, "Esc again", "Queue"), "Queue");
  assertEquals(submitControlHelp(true, "Esc again", "Queue"), "Esc again");
  assertEquals(
    submitControlHelp(false, "Esc again", "Stop", "Esc", "Running command"),
    "Stop Press Esc twice to interrupt. Running command",
  );
  assertEquals(
    submitControlHelp(true, "Esc again", "Stop", "Esc", "Running command"),
    "Esc again Running command",
  );
});
