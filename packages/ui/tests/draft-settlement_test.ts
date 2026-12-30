// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createDraftEdits,
  createDrafts,
  draftCaret,
  emptyDraft,
  insertChip,
  patchDraftOrEditorChip,
} from "@otk/client";
import { captureDraftSettlement } from "../components/prompt/draft-settlement.ts";
import type { PromptProps } from "../registries/prompt.ts";

Deno.test("captured settlement binds the initiating draft and reconciles its removed upload in undo", () => {
  const drafts = createDrafts();
  let key = "one", captures = 0;
  const write = drafts.writer(key);
  const part = {
    kind: "file",
    source: "upload",
    name: "image.png",
    mime: "image/png",
    dataBase64: "",
  } as const;
  const inserted = insertChip(emptyDraft(), 0, 0, "@image.png", part);
  const chip = { ...inserted.chips[0], pending: true };
  write({ ...inserted, chips: [chip] });
  const edits = createDraftEdits(write);
  const props: Pick<PromptProps, "onChange" | "captureDraftWriter"> = {
    onChange: (update) => drafts.writer(key)(update),
    captureDraftWriter() {
      captures++;
      return drafts.writer(key);
    },
  };
  const settle = captureDraftSettlement(props, edits.settle);
  edits.apply({ kind: "remove", id: chip.id }, draftCaret(0));
  key = "two";
  const other = drafts.writer(key)({ ...emptyDraft(), input: "Another draft" });
  settle((draft) =>
    patchDraftOrEditorChip(draft, chip.id, {
      pending: false,
      part: { ...part, dataBase64: "eA==" },
    })
  );
  assertEquals(captures, 1);
  assertEquals(drafts.current(key), other);
  assertEquals(drafts.current("one").chips, []);
  edits.apply({ kind: "undo" }, draftCaret(0));
  assertEquals(drafts.current("one").chips[0].pending, false);
  assertEquals(drafts.current("one").chips[0].part, {
    ...part,
    dataBase64: "eA==",
  });
});

Deno.test("standalone composers retain their supplied writer without a routing factory", () => {
  const drafts = createDrafts();
  const write = drafts.writer("standalone");
  let reconciled = 0;
  const settle = captureDraftSettlement(
    { onChange: write },
    () => reconciled++,
  );
  settle((draft) => ({ ...draft, input: "Finished" }));
  assertEquals(reconciled, 1);
  assertEquals(drafts.current("standalone").input, "Finished");
});
