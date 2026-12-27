// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  revealTargetEditor,
  revealTargetIssue,
  type ScrollRevealTarget,
} from "../features/target-settings-reveal.ts";

Deno.test("revealTargetEditor scrolls connected editor section to start and ignores disconnected targets", () => {
  const calls: unknown[] = [];
  const section: {
    isConnected: boolean;
    scrollIntoView(options?: ScrollIntoViewOptions): void;
  } = {
    isConnected: false,
    scrollIntoView(options) {
      calls.push(options);
    },
  };
  revealTargetEditor(undefined);
  revealTargetEditor(section);
  assertEquals(calls, []);
  section.isConnected = true;
  revealTargetEditor(section);
  assertEquals(calls, [{ block: "start", inline: "nearest" }]);
});

Deno.test("revealTargetIssue scrolls the first connected invalid field into view", () => {
  const calls: Array<{ key: string; options: unknown }> = [];
  const makeTarget = (
    key: string,
    isConnected: boolean,
  ): ScrollRevealTarget => ({
    isConnected,
    scrollIntoView(options) {
      calls.push({ key, options });
    },
  });
  const fields = new Map<string, ScrollRevealTarget>([
    ["disconnected", makeTarget("disconnected", false)],
    ["region", makeTarget("region", true)],
    ["workspace", makeTarget("workspace", true)],
  ]);

  assertEquals(revealTargetIssue(fields, ["missing", "disconnected"]), false);
  assertEquals(calls, []);

  assertEquals(
    revealTargetIssue(fields, ["disconnected", "region", "workspace"]),
    true,
  );
  assertEquals(calls, [
    { key: "region", options: { block: "nearest", inline: "nearest" } },
  ]);
});
