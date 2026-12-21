// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nativeProjectMetadata } from "../project-presentation.ts";

Deno.test("V1 project metadata retains the exact worktree inventory fingerprint", function testProjectMetadata() {
  const project = {
    id: "p",
    name: "Project",
    icon: { color: "blue" },
    worktree: "/root",
    sandboxes: ["/root/b", "/root/a"],
    time: { updated: 12, archived: 11 },
  };
  assertEquals(nativeProjectMetadata(project), {
    presentation: { id: "p", name: "Project", color: "#3250df" },
    updated: 12,
    topology: JSON.stringify(["/root", 11, ["/root/a", "/root/b"]]),
  });
  assertEquals(
    nativeProjectMetadata({ ...project, worktree: undefined }),
    undefined,
  );
});
