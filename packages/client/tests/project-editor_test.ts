// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { ProjectEditSnapshot, ProjectPatch } from "@otk/protocol";
import { createProjectEditor } from "../project-editor.ts";
import {
  createProjectSettings,
  type ProjectSettingsClock,
} from "../project-settings.ts";
import { operationFailureNote } from "../failure-features.ts";
import { RequestFailure } from "../failures.ts";

const target = { directory: "/fixture", projectID: "repo" };
const snapshot: ProjectEditSnapshot = {
  ...target,
  values: { name: "Before", icon: "", color: "", startScript: "" },
  fields: ["name", "icon", "color"],
  colors: [],
  hints: [],
};
function fixture(read?: (signal: AbortSignal) => Promise<ProjectEditSnapshot>) {
  let next = snapshot;
  let listener: (() => void) | undefined;
  let clock: ProjectSettingsClock = {
    generation: "one",
    revision: 1,
    availability: "ready",
  };
  let reads = 0, releases = 0;
  const source = createProjectSettings({
    target,
    clock: () => clock,
    watch: (receive) => {
      listener = receive;
      return () => {
        listener = undefined;
        releases++;
      };
    },
    read: (signal) => {
      reads++;
      return read?.(signal) ?? Promise.resolve(next);
    },
  });
  return {
    source,
    observe(clockChange: Partial<ProjectSettingsClock>) {
      clock = { ...clock, ...clockChange };
      listener?.();
      return source.settled();
    },
    native(patch: ProjectPatch, change?: Partial<ProjectEditSnapshot>) {
      next = { ...next, ...change, values: { ...next.values, ...patch } };
      return this.observe({ revision: clock.revision + 1 });
    },
    get reads() {
      return reads;
    },
    get releases() {
      return releases;
    },
  };
}

Deno.test("project settings coalesce invalidation, fence an old generation, and release their watcher", async () => {
  const first = Promise.withResolvers<ProjectEditSnapshot>();
  const second = Promise.withResolvers<ProjectEditSnapshot>();
  const pending = [first, second];
  const started: AbortSignal[] = [];
  const view = fixture((signal) => {
    started.push(signal);
    return pending.shift()!.promise;
  });
  const published: string[] = [];
  view.source.subscribe(() => {
    if (view.source.state.availability === "ready") {
      published.push(view.source.state.snapshot!.values.name);
    }
  });
  await Promise.resolve();
  assertEquals(view.reads, 1);
  void view.observe({ revision: 2 });
  void view.observe({ revision: 2 });
  assertEquals(view.reads, 1);
  void view.observe({ generation: "two", revision: 1 });
  assert(started[0].aborted);
  first.resolve(snapshot);
  const done = view.source.settled();
  second.resolve({
    ...snapshot,
    values: { ...snapshot.values, name: "Fresh" },
  });
  await done;
  assertEquals(published, ["Fresh"]);
  assertEquals(view.reads, 2);
  await view.observe({ revision: 1 });
  assertEquals(view.reads, 2);
  view.source.dispose();
  assertEquals(view.releases, 1);
  await view.observe({ revision: 2 });
  assertEquals(view.reads, 2);
});

Deno.test("project editor overlays only edits, reports one conflict episode, and requires review before sending expected values", async () => {
  const view = fixture();
  const written: { patch: ProjectPatch; expected: ProjectPatch }[] = [];
  const toast: (string | undefined)[] = [];
  const editor = createProjectEditor({
    source: view.source,
    target,
    update: async (captured, patch, expected) => {
      assertEquals(captured, target);
      written.push({ patch, expected });
      await view.native(patch);
    },
    reportOperation: (report) => {
      toast.push(operationFailureNote(report)?.id);
    },
  });
  await view.source.settled();
  editor.edit("name", "After");
  editor.edit("startScript", "must not send");
  await view.native({ name: "Concurrent", color: "blue" });
  assertEquals(editor.state.values.name, "After");
  assertEquals(editor.state.values.color, "blue");
  assertEquals(editor.state.fields, ["name", "icon", "color"]);
  assertEquals(editor.state.conflicts.name?.updated, "Concurrent");
  assertEquals(editor.state.canSave, false);
  await editor.save();
  assertEquals(written, []);
  await view.native({ name: "Concurrent" });
  assertEquals(toast.length, 1);
  editor.resolve("name", "keep");
  assert(editor.state.canSave);
  await view.native({ name: "Newer" });
  assertEquals(toast.length, 2);
  assert(toast[0] !== toast[1]);
  editor.resolve("name", "keep");
  await editor.save();
  assertEquals(written, [{
    patch: { name: "After" },
    expected: { name: "Newer" },
  }]);
  assertEquals(editor.state.dirty, false);
  assertEquals(toast.length, 2);
  editor.dispose();
  assertEquals(view.releases, 1);
});

Deno.test("project draft survives reconnect/reload sparsely and never writes to a changed target or unsupported field", async () => {
  const view = fixture();
  const update = () => Promise.reject(new Error("must not send"));
  const editor = createProjectEditor({ source: view.source, target, update });
  await view.source.settled();
  editor.edit("name", "Draft name");
  const checkpoint = editor.checkpoint();
  assertEquals(checkpoint, {
    version: 1,
    fields: {
      name: {
        value: "Draft name",
        baseAtFirstEdit: "Before",
        editVersion: 1,
        observedDuringSave: undefined,
      },
    },
  });
  editor.dispose();
  const reopened = fixture();
  const after = createProjectEditor({
    source: reopened.source,
    target,
    update,
  });
  await reopened.native({ name: "Outside", color: "blue" });
  after.restore(checkpoint);
  assertEquals(after.state.values.name, "Draft name");
  assertEquals(after.state.values.color, "blue");
  await reopened.observe({ availability: "unavailable" });
  assertEquals(after.state.availability, "unavailable");
  await reopened.observe({ generation: "two", availability: "ready" });
  assertEquals(after.state.conflicts.name?.updated, "Outside");
  await reopened.native({}, { fields: ["color"] });
  assertEquals(after.state.conflicts.name?.supported, false);
  assertEquals(after.state.values.name, "Draft name");
  await after.save();
  await reopened.native({ name: "Other project" }, { projectID: "other" });
  assertEquals(after.state.availability, "retargeted");
  assertEquals(after.state.values.name, "Draft name");
  after.dispose();
});

Deno.test("legacy full-form retention requires review only where its values differ from the current project", async () => {
  const view = fixture();
  const editor = createProjectEditor({
    source: view.source,
    target,
    update: () => Promise.resolve(),
  });
  await view.source.settled();
  editor.restore({ ...snapshot.values, name: "Old draft" });
  assertEquals(Object.keys(editor.state.conflicts), ["name"]);
  assertEquals(editor.state.canSave, false);
  await view.native({ name: "Old draft" }); // Native converges to the draft.
  assertEquals(editor.state.dirty, false);
  editor.dispose();
});

Deno.test("project save joins duplicate calls, preserves a later edit, and does not conflict on its own echo", async () => {
  const view = fixture();
  const write = Promise.withResolvers<void>();
  let calls = 0;
  const editor = createProjectEditor({
    source: view.source,
    target,
    update(captured, patch) {
      calls++;
      assertEquals(captured, target);
      assertEquals(patch, { name: "First" });
      return write.promise;
    },
  });
  await view.source.settled();
  editor.edit("name", "First");
  const saving = editor.save();
  assertEquals(saving, editor.save());
  editor.edit("name", "Later");
  await view.native({ name: "First" });
  write.resolve();
  await saving;
  assertEquals(calls, 1);
  assertEquals(editor.state.values.name, "Later");
  assertEquals(editor.state.conflicts, {});
  assertEquals(editor.state.canSave, true);
  assertEquals(editor.dismiss(() => false), false);
  assertEquals(editor.dismiss(() => true), true);
  assertEquals(editor.dismiss(), false);
  assertEquals(editor.state.confirming, true);
  editor.keepEditing();
  assertEquals(editor.state.confirming, false);
  editor.dispose();
});

Deno.test("project save remembers an observed race even if its own value arrives afterward", async () => {
  const view = fixture();
  const write = Promise.withResolvers<void>();
  const editor = createProjectEditor({
    source: view.source,
    target,
    update: () => write.promise,
  });
  await view.source.settled();
  editor.edit("name", "Mine");
  const saving = editor.save();
  await view.native({ name: "Outside" });
  await view.native({ name: "Mine" });
  write.resolve();
  await saving;
  assertEquals(editor.state.conflicts.name, {
    updated: "Mine",
    observed: "Outside",
    supported: true,
  });
  assertEquals(editor.state.canSave, false);
  editor.resolve("name", "restore");
  assertEquals(editor.state.values.name, "Outside");
  assertEquals(editor.state.canSave, true);
  editor.dispose();
});

Deno.test("preflight conflict rejoins the publication without duplicating its toast", async () => {
  let native = snapshot;
  const view = fixture(() => Promise.resolve(native));
  const reported: (string | undefined)[] = [];
  const editor = createProjectEditor({
    source: view.source,
    target,
    update: () =>
      Promise.reject(
        new RequestFailure({
          code: "project.conflict",
          diagnosticID: "preflight",
          retry: "new-intent",
        }),
      ),
    reportOperation: (report) => {
      reported.push(operationFailureNote(report)?.id);
    },
  });
  await view.source.settled();
  editor.edit("name", "Mine");
  native = { ...snapshot, values: { ...snapshot.values, name: "Outside" } };
  await editor.save();
  assertEquals(editor.state.conflicts.name?.updated, "Outside");
  assertEquals(reported.length, 1);
  editor.dispose();
});

Deno.test("a closed project editor still reports its submitted save failure", async () => {
  const view = fixture(), write = Promise.withResolvers<void>();
  const reported: (string | undefined)[] = [];
  const editor = createProjectEditor({
    source: view.source,
    target,
    sidecarId: "one",
    update: () => write.promise,
    reportOperation: (report) => {
      reported.push(operationFailureNote(report)?.id);
    },
  });
  await view.source.settled();
  editor.edit("name", "After");
  const saving = editor.save();
  editor.dispose();
  write.reject(
    new RequestFailure({
      code: "project.readback",
      diagnosticID: "closed-save",
      retry: "new-intent",
    }),
  );
  await assertRejects(() => saving, RequestFailure);
  assertEquals(reported, ["operation/one/closed-save"]);
});

Deno.test("image intent captures its base before decoding; cleared or retired images cannot replace it", async () => {
  const view = fixture();
  const editor = createProjectEditor({
    source: view.source,
    target,
    update: () => Promise.resolve(),
  });
  await view.source.settled();
  const first = Promise.withResolvers<string>();
  const reading = editor.image(() => first.promise);
  await view.native({ icon: "Outside image" });
  first.resolve("Draft image");
  await reading;
  assertEquals(editor.state.values.icon, "Draft image");
  assertEquals(editor.state.conflicts.icon?.updated, "Outside image");
  const cleared = Promise.withResolvers<string>();
  const late = editor.image(() => cleared.promise);
  editor.edit("icon", "");
  cleared.resolve("late image");
  await late;
  assertEquals(editor.state.values.icon, "");
  const retired = Promise.withResolvers<string>();
  const pending = editor.image(() => retired.promise);
  editor.dispose();
  retired.resolve("retired image");
  await pending;
  assertEquals(editor.state.values.icon, "");
});
