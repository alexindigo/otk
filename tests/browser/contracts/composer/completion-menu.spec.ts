// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";

test.use({ profile: "composer-catalog" });

test("composer.completion-lists-ranked-files-beyond-ten", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  // The composer-catalog fixture already has candidate-0 through candidate-229.
  const files = Object.fromEntries(Array.from({ length: 90 }, (_, index) => [
    `catalog/nested/candidate-${230 + index}.txt`,
    `Candidate ${230 + index}\n`,
  ]));
  await state.controller.call("writeProjectFiles", {
    lease: state.lease.lease,
    files,
  });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Project with 320 candidate files",
  });
  await openSession(state, page, session.id);
  await prompt(page).fill("@");
  const menu = page.getByRole("listbox", { name: "Prompt completions" });
  await expect.poll(() =>
    menu.getByRole("option", { name: /candidate-/ }).count()
  )
    .toBeGreaterThan(10);
  await prompt(page).fill("@candidate-319.txt");
  await expect(
    menu.getByRole("option", { name: "catalog/nested/candidate-319.txt" }),
  )
    .toBeVisible();
});
