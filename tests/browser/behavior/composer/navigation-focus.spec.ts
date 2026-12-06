// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";

const tags = { tag: ["@composer", "@sessions", "@isolated"] };
test.use({ profile: "contract-sessions-memory" });

async function typeIntoComposer(page: Page, text: string) {
  const editor = prompt(page);
  await expect(editor).toBeEditable();
  await expect(editor).toBeFocused();
  await page.keyboard.type(text);
  await expectPrompt(editor, text);
}

test("composer.autofocus-follows-visibility", tags, async ({
  isolatedState: state,
  page,
}) => {
  const { entries } = await state.observe<
    { entries: { directory: string }[] }
  >();
  for (const sessionID of ["tstv1-remembered", "tstv1-atmosphera"]) {
    await state.product("sessions.opened", { sessionID, opened: true });
  }
  await openSession(state, page, "tstv1-remembered");
  await typeIntoComposer(page, "after mounting");
  const project = page.locator(
    `.otk-project-row[data-project=${
      JSON.stringify(entries[1].directory)
    }] .otk-project-open`,
  );
  await project.click();
  await expect(page).toHaveURL(/tstv1-atmosphera$/);
  await typeIntoComposer(page, "from another project");

  // Same editor lifetime and route: exercise layout visibility directly so
  // the assertion cannot pass through a navigation hook.
  const editor = prompt(page);
  const node = (await editor.elementHandle())!;
  await node.evaluate((element) => element.style.display = "none");
  await expect(editor).toBeHidden();
  await expect(editor).not.toBeFocused();
  await node.evaluate((element) => element.style.removeProperty("display"));
  await expect(editor).toBeVisible();
  await expect(editor).toBeFocused();
  await page.keyboard.type(" and after showing");
  await expectPrompt(editor, "from another project and after showing");
});

test("composer.autofocus-after-modal-releases-attention", tags, async ({
  isolatedState: state,
  page,
}) => {
  await openSession(state, page, "tstv1-remembered");
  const opener = page.locator(".otk-task-new");
  for (const dismissal of ["button", "Escape"]) {
    await opener.click();
    const dialog = page.getByRole("dialog", { name: /New task/i });
    await expect(dialog).toBeVisible();
    await expect.poll(() =>
      dialog.evaluate((element) => element.contains(document.activeElement))
    ).toBe(true);
    await expect(prompt(page)).not.toBeFocused();
    if (dismissal === "Escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: /Close New task/i }).click();
    await expect(dialog).not.toBeVisible();
    await typeIntoComposer(page, `after ${dismissal}`);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await expectPrompt(prompt(page), "");
  }
});

test("composer.visibility-does-not-take-another-editors-focus", tags, async ({
  isolatedState: state,
  page,
}) => {
  await openSession(state, page, "tstv1-remembered");
  const editor = prompt(page);
  const search = page.getByRole("searchbox", {
    name: "Search sessions by title",
  });
  await search.click();
  const box = (await editor.elementHandle())!;
  await box.evaluate((element) => element.style.display = "none");
  await expect(editor).toBeHidden();
  await box.evaluate((element) => element.style.removeProperty("display"));
  await expect(editor).toBeVisible();
  await page.keyboard.type("Search stays here");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Search stays here");
  await expectPrompt(editor, "");
});
