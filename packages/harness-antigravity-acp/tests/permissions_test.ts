// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { permissionRequest } from "../permissions.ts";
import { toolUpdate } from "../protocol.ts";

function request(
  tool: Record<string, unknown>,
  tracked?: ReturnType<typeof toolUpdate>,
) {
  return permissionRequest(
    "permission",
    {
      toolCall: { toolCallId: "tool", ...tool },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    },
    123,
    tracked,
  );
}

Deno.test("Antigravity approvals show the untruncated native command and cwd", () => {
  const command = `echo ${"a".repeat(20_000)}`;
  const approval = request({
    kind: "execute",
    title: "Run run_command?",
    rawInput: { CommandLine: command, Cwd: "/workspace" },
  });
  assertEquals(approval.detail, { kind: "bash", command, cwd: "/workspace" });
  assertEquals(approval.patterns, [command]);
  assertEquals(approval.alwaysPatterns, []);
  assertEquals(approval.permissionKind, "execute");
});

Deno.test("Antigravity approvals prefer request input and fall back to the live tool", () => {
  const tracked = toolUpdate({
    toolCallId: "tool",
    title: "Run run_command?",
    rawInput: { CommandLine: "tracked", Cwd: "/tracked" },
  });
  const fallback = request({ kind: "execute" }, tracked);
  assertEquals(fallback.detail, {
    kind: "bash",
    command: "tracked",
    cwd: "/tracked",
  });
  assertEquals(fallback.patterns, ["tracked"]);
  const explicit = request({
    kind: "execute",
    rawInput: { CommandLine: "request", Cwd: "/request" },
  }, tracked);
  assertEquals(explicit.detail, {
    kind: "bash",
    command: "request",
    cwd: "/request",
  });
  assertEquals(explicit.patterns, ["request"]);
});

Deno.test("Antigravity approvals distinguish reviewable diffs from path-only tools", () => {
  const diff = {
    type: "diff",
    path: "/fixture",
    oldText: "before",
    newText: "after",
  };
  const edit = request({ kind: "edit", content: [diff] });
  assertEquals(edit.detail?.kind, "edit");
  assertEquals(edit.patterns, ["/fixture"]);
  for (
    const tool of [
      { kind: "edit", rawInput: { TargetFile: "/fixture" } },
      { kind: "read", rawInput: { AbsolutePath: "/fixture" } },
    ]
  ) {
    const pathOnly = request(tool);
    assertEquals(pathOnly.detail, { kind: "generic", summary: "/fixture" });
    assertEquals(pathOnly.patterns, ["/fixture"]);
  }
  const unknown = request({ title: "Review", rawInput: [false] });
  assertEquals(unknown.detail, { kind: "generic", summary: "Review" });
  assertEquals(unknown.patterns, []);
});
