// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { ExecutionSet, ExecutionSetting } from "@otk/protocol";
import { CommandHub } from "../commands.ts";
import { createExecutionEditor } from "../execution-editor.ts";
import { createPrograms } from "../programs.ts";
import { createState, type StateFactory } from "../state.ts";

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

Deno.test("execution save publishes its own result even when the next edit is already dirty", async () => {
  const programs = createPrograms();
  const scope = { kind: "project", id: "pinned" } as const;
  function publish(revision: number, setting: ExecutionSetting) {
    programs.receive({
      t: "programs",
      revision,
      auto: false,
      programs: [],
      members: {},
      execution: [{
        scope,
        setting,
        desired: { mode: "host" },
        targetKind: "host-default",
      }],
    });
  }
  publish(1, { mode: "inherit" });
  const receipt = Promise.withResolvers<void>();
  let editNext: (() => void) | undefined;
  const factory: StateFactory = (initial) => {
    const store = createState(initial);
    store.subscribe(() => editNext?.());
    return store;
  };
  const failure = new Error("save rejected");
  let reject = true;
  const editor = createExecutionEditor({
    projectID: scope.id,
    name: "Project",
    programs,
    liveID: () => scope.id,
    connected: () => true,
    showStatus: () => false,
    save: () => reject ? Promise.reject(failure) : receipt.promise,
    factory,
  });
  editor.edit({ mode: "host" });
  await assertRejects(() => editor.save(), Error, "save rejected");
  assertEquals(editor.canSave, true);
  let publications = 0;
  await assertRejects(() => editor.save(() => publications++));
  assertEquals(publications, 0);
  assertEquals(editor.checkpoint(), { mode: "host" });

  reject = false;
  const hub = new CommandHub();
  hub.register({
    id: "execution.save",
    title: "Save execution",
    category: "Controls",
    scope: "control",
    enabled: () => editor.canSave,
    run: (context) => editor.save(context.published),
  });
  const action = hub.control("execution.save", undefined, {
    target: { label: "Project" },
    unshown: "The execution setting was not saved.",
    recovery: "Try again.",
  });
  const outcome = action.run();
  await Promise.resolve();
  assertEquals(editor.saving, true);
  editNext = () => {
    if (editor.saving) return;
    editNext = undefined;
    // The next edit takes effect synchronously before the old command returns.
    editor.edit({ mode: "inherit" });
  };
  publish(2, { mode: "host" });
  receipt.resolve();
  assertEquals(await outcome, { kind: "shown" });
  assertEquals(editor.project?.setting, { mode: "host" });
  assertEquals(editor.checkpoint(), { mode: "inherit" });
  assertEquals(editor.canSave, true);
});
