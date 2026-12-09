// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createProgramPathsEditor, readPathDraft } from "../programs.ts";
import { createState } from "../state.ts";

Deno.test("path editor shows pending synchronously and retains the exact draft on refusal", async () => {
  const outcome = Promise.withResolvers<void>();
  const editor = createProgramPathsEditor(createState, (change) => {
    assertEquals(change, { field: "readonly", add: ["~/notes file"] });
    return outcome.promise;
  });
  editor.setPath("~/notes file");
  editor.setField("readonly");
  const save = editor.add();
  assertEquals(editor.pending, true);
  outcome.reject(new Error("Template changed on disk"));
  await save;
  assertEquals(editor.path, "~/notes file");
  assertEquals(editor.pending, false);
  assertEquals(editor.error, "Template changed on disk");
});

Deno.test("path editor clears the submitted draft only on success", async () => {
  const editor = createProgramPathsEditor(createState, () => Promise.resolve());
  editor.setPath("~/Builds");
  await editor.add();
  assertEquals(editor.path, "");
  assertEquals(editor.error, "");
  assertEquals(editor.pending, false);
});

Deno.test("path editor reloads valid drafts without interpreting invalid storage as input", () => {
  assertEquals(readPathDraft('{"path":"~/notes file","field":"readonly"}'), {
    path: "~/notes file",
    field: "readonly",
  });
  assertEquals(readPathDraft('{"path":"~/somewhere","field":"unknown"}'), {
    path: "",
    field: "mounts",
  });
});
