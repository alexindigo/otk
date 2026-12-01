// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ExecutionSet } from "@otk/protocol";
import { createExecutionEditor } from "../execution-editor.ts";
import { createPrograms } from "../programs.ts";

Deno.test("execution saves an explicit Host without updating a successor project", async () => {
  const programs = createPrograms();
  programs.receive({
    t: "programs",
    revision: 1,
    auto: false,
    programs: [],
    members: {},
    execution: [{
      scope: { kind: "project", id: "pinned" },
      setting: { mode: "inherit" },
      desired: { mode: "host" },
      targetKind: "host-default",
    }],
  });
  let id = "pinned";
  const sent: ExecutionSet[] = [];
  const editor = createExecutionEditor({
    projectID: id,
    name: "Project",
    programs,
    liveID: () => id,
    connected: () => true,
    showStatus: () => false,
    save: (value) => {
      sent.push(value);
      return Promise.resolve();
    },
  });
  editor.edit({ mode: "host" });
  assertEquals(editor.dirty, true);
  id = "successor";
  assertEquals(editor.retargeted, true);
  assertEquals(editor.canSave, false);
  await editor.save();
  assertEquals(sent, []);
  id = "pinned";
  await editor.save();
  assertEquals(sent, [{
    scope: { kind: "project", id: "pinned" },
    mode: "host",
  }]);
});
