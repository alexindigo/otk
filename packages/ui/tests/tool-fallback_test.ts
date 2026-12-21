// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ExternalCall } from "@otk/protocol";
import { toolBrief, ToolRegistry } from "../registries/renderers.ts";
import { taskToolTarget } from "../components/tools/task-target.ts";

Deno.test("task presentation identifies a pending subagent before its name arrives", () => {
  assertEquals(taskToolTarget({ status: "pending" }), "subagent");
  assertEquals(
    taskToolTarget({ status: "pending", agent: "junior" }),
    "junior",
  );
  assertEquals(taskToolTarget({ status: "completed" }), "Unknown agent");
});

Deno.test("unknown tool presentation has one name and only distinct detail", () => {
  const registry = new ToolRegistry();
  const call: ExternalCall = {
    tool: "external",
    callID: "call",
    name: "custom",
    summary: "",
    status: "completed",
    time: {},
  };
  for (const summary of ["", "custom"]) {
    const { icon, ...presentation } = registry.presentation({
      ...call,
      summary,
    });
    assertEquals(icon(), null);
    assertEquals(presentation, {
      verb: "custom",
      summary: undefined,
    });
  }
  assertEquals(
    registry.presentation({ ...call, summary: "A distinct title" }).summary,
    "A distinct title",
  );
  assertEquals(
    registry.presentation({ ...call, summary: "A distinct title" }).target,
    "A distinct title",
  );
  assertEquals(
    registry.presentation({
      ...call,
      name: "execute",
      input: JSON.stringify({
        code: 'return search({ namespace: "sessions" });',
      }),
    }).target,
    "search(sessions)",
  );
});

Deno.test("an external target sourced from a summary is displayed once", () => {
  const registry = new ToolRegistry();
  const call: ExternalCall = {
    tool: "external",
    callID: "call",
    name: "read_file",
    summary: `File\n${"long/".repeat(40)}README.md`,
    status: "completed",
    time: {},
  };
  const presentation = registry.presentation(call);
  assertEquals(presentation.summary, call.summary);
  assertEquals(toolBrief(call, presentation), undefined);
  assertEquals(
    toolBrief(call, { ...presentation, summary: "Additional details" }),
    "Additional details",
  );
});
