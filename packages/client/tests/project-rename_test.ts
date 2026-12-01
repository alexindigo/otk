// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertObjectMatch, assertRejects } from "@std/assert";
import { operationFailureNote } from "../failure-features.ts";
import { RequestFailure } from "../failures.ts";
import { createProjectRename } from "../project-rename.ts";

const project = {
  directory: "/fixture",
  sidecarId: "one",
  projectID: "native-1",
  title: "Fixture",
};

Deno.test("project rename validates, trims, and sends reset as the empty native name", async () => {
  const updates: unknown[] = [];
  const owner = createProjectRename({
    update(target, name) {
      updates.push({ ...target, name });
      return Promise.resolve();
    },
  });
  owner.start(project);
  await owner.commit("  Fixture ");
  assertEquals(owner.state.editing, undefined);
  owner.start(project);
  await owner.commit("  ");
  assertEquals(
    owner.state.invalid,
    "Enter a name. Reset name in the row menu restores the folder name.",
  );
  assertEquals(owner.state.editing, project);
  assertEquals(updates, []);
  await owner.commit("  Fixture app  ");
  assertEquals(owner.state.editing, undefined);
  await owner.reset(project);
  assertEquals(updates, [
    { ...project, name: "Fixture app" },
    { ...project, name: "" },
  ]);
});

Deno.test("a rejected project rename keeps the typed name and context for retry", async () => {
  let label = project.title;
  const owner = createProjectRename({
    update(_, name) {
      if (name === "Denied") {
        return Promise.reject(new Error("Native rejected the name"));
      }
      label = name;
      return Promise.resolve();
    },
  });
  owner.start(project);
  await owner.commit("Denied");
  assertEquals(owner.state.editing, project);
  assertEquals(owner.state.input, "Denied");
  assertObjectMatch(owner.state.error || {}, {
    kind: "error",
    failure: { action: "Renaming project", target: { label: "Fixture" } },
  });
  await owner.commit("Retried");
  assertEquals(label, "Retried");
  assertEquals(owner.state.error, undefined);
  assertEquals(owner.state.editing, undefined);
});

Deno.test("an admitted project rename retains the edit until native confirmation", async () => {
  const write = Promise.withResolvers<void>();
  const owner = createProjectRename({
    update: () => write.promise,
  });
  owner.start(project);
  const saving = owner.commit("After");
  owner.cancel();
  owner.start({ ...project, directory: "/another" });
  assertEquals(owner.state.editing, project);
  assertEquals(owner.state.pendingTitle, "After");
  write.resolve();
  await saving;
  assertEquals(owner.state.editing, undefined);
  assertEquals(owner.state.pendingTitle, undefined);
});

Deno.test("project rename and reset report each rejected operation under its diagnostic ID", async () => {
  const reported: (string | undefined)[] = [];
  let attempts = 0;
  const owner = createProjectRename({
    update() {
      const failure = new RequestFailure({
        code: "project.readback",
        diagnosticID: `attempt-${++attempts}`,
        retry: "new-intent",
      });
      return Promise.reject(failure);
    },
    reportOperation: (report) => {
      reported.push(operationFailureNote(report)?.id);
    },
  });
  owner.start(project);
  await owner.commit("Denied");
  await owner.commit("Denied", "blur");
  await owner.commit("Denied");
  await assertRejects(() => owner.reset(project), RequestFailure);
  assertEquals(attempts, 3);
  assertEquals(reported, [
    "operation/one/attempt-1",
    "operation/one/attempt-2",
    "operation/one/attempt-3",
  ]);
  assertEquals(owner.state.input, "Denied");
});

Deno.test("a confirmed project rename releases the editor without an exact label broadcast", async () => {
  const owner = createProjectRename({
    update: () => Promise.resolve(),
  });
  owner.start(project);
  await owner.commit("Submitted name");
  assertEquals(owner.state.pendingTitle, undefined);
  assertEquals(owner.state.editing, undefined);
  owner.start(project);
  assertEquals(owner.editing, true);
});

Deno.test("project rename and reset exclude one another until the write settles", async () => {
  let write = Promise.withResolvers<void>();
  const calls: string[] = [];
  const owner = createProjectRename({
    update: (_, name) => {
      calls.push(name);
      return write.promise;
    },
  });
  owner.start(project);
  const renamed = owner.commit("Changed");
  const competingReset = owner.reset(project);
  assertEquals(calls, ["Changed"]);
  assertEquals(owner.canSubmit(), false);
  write.resolve();
  await Promise.all([renamed, competingReset]);

  write = Promise.withResolvers<void>();
  owner.start(project);
  const reset = owner.reset(project);
  await owner.commit("Not admitted");
  assertEquals(calls, ["Changed", ""]);
  assertEquals(owner.canSubmit(), false);
  const rejected = assertRejects(() => reset, Error, "Reset failed");
  write.reject(new Error("Reset failed"));
  await rejected;
  assertEquals(owner.canSubmit(), true);
  write = Promise.withResolvers<void>();
  const retry = owner.commit("Changed");
  write.resolve();
  await retry;
  assertEquals(calls, ["Changed", "", "Changed"]);
});
