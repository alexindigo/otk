// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { createFailurePresenter, createFormIntent } from "@otk/client";
import { pendingFormFieldValue } from "../components/form-submission.ts";
import { taskNameDirty } from "../features/task-name-dirty.ts";

Deno.test("the task name guard protects only edits to the initial name before submission", () => {
  assertEquals(taskNameDirty("", "", undefined), false);
  assertEquals(taskNameDirty("Original", "Original", undefined), false);
  assertEquals(taskNameDirty("Edited", "", undefined), true);
  assertEquals(taskNameDirty("Edited", "Original", undefined), true);
});

Deno.test("the task name guard exempts only the exact pending value and releases it after failure", async () => {
  const intent = createFormIntent<FormData, void>({
    capture: (data) => data,
    presenter: createFailurePresenter(),
  });
  const data = new FormData();
  data.set("taskName", "  Edited  ");
  const save = Promise.withResolvers<void>();
  const work = intent.submit(data, () => save.promise);
  const pendingName = () => pendingFormFieldValue(intent.state, "taskName");

  assertEquals(pendingName(), "  Edited  ");
  assertEquals(pendingFormFieldValue(intent.state, "missing"), undefined);
  assertEquals(taskNameDirty("  Edited  ", "Original", pendingName()), false);
  assertEquals(taskNameDirty("Edited", "Original", pendingName()), true);
  assertEquals(taskNameDirty("Newer", "Original", pendingName()), true);

  save.reject(new Error("Save failed"));
  await assertRejects(() => work);
  assertEquals(intent.state.captured?.get("taskName"), "  Edited  ");
  assertEquals(pendingName(), undefined);
  assertEquals(taskNameDirty("  Edited  ", "Original", pendingName()), true);
});

Deno.test("the form exposes only pending text entries, never retained or non-text values", async () => {
  const intent = createFormIntent<FormData, void>({
    capture: (data) => data,
    presenter: createFailurePresenter(),
  });
  const data = new FormData();
  data.set("text", "");
  data.set("file", new Blob(["content"]), "file.txt");
  const work = intent.submit(data, () => Promise.resolve());

  assertEquals(pendingFormFieldValue(intent.state, "text"), "");
  assertEquals(pendingFormFieldValue(intent.state, "file"), undefined);
  await work;
  assertEquals(pendingFormFieldValue(intent.state, "text"), undefined);
});
