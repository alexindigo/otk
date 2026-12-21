// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assertEquals } from "@std/assert";
import type { PermissionRequest } from "@otk/protocol";
import {
  emptyContent,
  oldestPermission,
  permissionTool,
  reduce,
  toolWaitingForPermission,
} from "@otk/client";
const nodes: Record<string, { parentID?: string }> = {
  root: {},
  child: { parentID: "root" },
  grandchild: { parentID: "child" },
  other: {},
  cycleA: { parentID: "cycleB" },
  cycleB: { parentID: "cycleA" },
};
const lookup = (id: string) => nodes[id];
Deno.test("pending file tools borrow the canonical permission preview, then return to settled native files", () => {
  const pending = {
    id: "edit",
    sessionID: "root",
    kind: "edit",
    title: "Edit",
    patterns: [],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    time: 1,
    toolCall: "call_edit",
    detail: {
      kind: "edit" as const,
      files: [{
        path: "README.md",
        status: "modified" as const,
        additions: 1,
        deletions: 1,
        hunks: [],
      }],
    },
  };
  for (const tool of ["edit", "patch"] as const) {
    const call = {
      callID: "call_edit",
      tool,
      status: "running" as const,
      time: {},
      path: "README.md",
      files: [],
      diagnostics: [],
    };
    const projected = permissionTool(call, [pending]);
    assertEquals(
      "files" in projected && projected.files === pending.detail.files,
      true,
    );
    assertEquals(
      permissionTool(call, [{ ...pending, toolCall: "other" }]),
      call,
    );
    assertEquals(permissionTool({ ...call, status: "completed" }, [pending]), {
      ...call,
      status: "completed",
    });
    assertEquals(permissionTool(call, []), call);
  }
});
const request = (
  id: string,
  sessionID: string,
  time: number,
): PermissionRequest => ({
  id,
  sessionID,
  time,
  kind: "bash",
  title: "bash",
  patterns: ["echo otk"],
  alwaysPatterns: ["echo *"],
  options: standardPermissionOptions,
  detail: { kind: "bash", command: "echo otk" },
});
Deno.test("tool waiting follows its call or delegated child, not an unrelated request", () => {
  const tool = {
    tool: "bash" as const,
    callID: "run",
    status: "running" as const,
    time: {},
    command: "echo otk",
    output: "",
  };
  const child = request("child", "child", 1);
  const direct = { ...request("direct", "root", 2), toolCall: "run" };
  assertEquals(toolWaitingForPermission(tool, [child]), false);
  assertEquals(toolWaitingForPermission(tool, [direct]), true);
  assertEquals(
    toolWaitingForPermission({ ...tool, childSessionID: "child" }, [child]),
    true,
  );
});
Deno.test("permission selector shows oldest descendant and ignores an earlier unrelated request", () => {
  const old = request("old", "grandchild", 2),
    newer = request("new", "root", 4),
    unrelated = request("other", "other", 1);
  assertEquals(oldestPermission([newer, unrelated, old], "root", lookup), old);
  assertEquals(oldestPermission([unrelated], "root", lookup), undefined);
});
Deno.test("permission updates preserve oldest-arrival ties, deduplicate IDs and remove answered requests", () => {
  const old = request("zzz", "child", 2), next = request("aaa", "root", 2);
  let state = reduce(emptyContent(), { op: "permission.upsert", request: old });
  state = reduce(state, { op: "permission.upsert", request: next });
  state = reduce(state, {
    op: "permission.upsert",
    request: { ...old, title: "updated" },
  });
  assertEquals(state.permissions.map((p) => p.id), ["zzz", "aaa"]);
  state = reduce(state, {
    op: "permission.remove",
    requestID: "zzz",
    sessionID: "child",
  });
  assertEquals(oldestPermission(state.permissions, "root", lookup), next);
});
