// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  completeUpload,
  holdUploads,
  prompt,
  readyChips,
} from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";

const tags = { tag: ["@composer", "@sessions"] };

test("composer.focus-deep-link-and-reload-accept-typing", tags, async ({
  state,
  page,
}) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Open and reload with focus",
  });
  await openSession(state, page, session.id);
  const editor = prompt(page);
  await expect(editor).toBeEditable();
  await expect(editor).toBeFocused();
  await page.keyboard.type("typed after opening");
  await expectPrompt(editor, "typed after opening");

  await page.reload();
  await expect(editor).toBeEditable();
  await expect(editor).toBeFocused();
  await page.keyboard.type(" and after reload");
  await expectPrompt(editor, "typed after opening and after reload");
});

test("composer.focus-follows-row-and-crumb-selection", tags, async ({
  state,
  page,
}) => {
  const first = await state.native<{ id: string }>("/session", "POST", {
    title: "Focus from crumb",
  });
  const second = await state.native<{ id: string }>("/session", "POST", {
    title: "Focus from row",
  });
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Composer focus navigation",
    sessions: [first.id, second.id],
  });
  await state.product("sessions.opened", { sessionID: first.id, opened: true });
  await openSession(state, page, first.id);
  const editor = prompt(page);
  await page.locator(`[data-session="${second.id}"] .otk-session-open`).click();
  await expect(page).toHaveURL(new RegExp(`${second.id}$`));
  await expect(editor).toBeFocused();
  await page.keyboard.type("from the row");
  await expectPrompt(editor, "from the row");
  await page.locator(`[data-crumb="${first.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`${first.id}$`));
  await expect(editor).toBeFocused();
  await page.keyboard.type("from the crumb");
  await expectPrompt(editor, "from the crumb");
});

test("composer.focus-does-not-replay-on-draft-publication", tags, async ({
  state,
  page,
}) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Do not replay editor readiness",
  });
  await openSession(state, page, session.id);
  const editor = prompt(page);
  await expect(editor).toBeFocused();
  const footer = page.locator(".otk-prompt-actions");
  const mountedEditor = await editor.elementHandle();
  const mountedFooter = await footer.elementHandle();
  const footerBox = await footer.boundingBox();
  await holdUploads(page);
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Attach files", exact: true }).click(),
  ]);
  await chooser.setFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("release notes"),
  });
  await expect(editor).toBeFocused();
  const timeline = page.getByRole("tab", { name: "Timeline", exact: true });
  await timeline.click();
  await expect(timeline).toBeFocused();
  await timeline.blur();
  await expect(editor).not.toBeFocused();
  await completeUpload(page, 0);
  await expect(readyChips(page)).toHaveCount(1);
  await expect(editor).toBeEditable();
  await expect(editor).not.toBeFocused();
  expect(
    await editor.evaluate((node, mounted) => node === mounted, mountedEditor),
  )
    .toBe(true);
  expect(
    await footer.evaluate((node, mounted) => node === mounted, mountedFooter),
  )
    .toBe(true);
  expect(await footer.boundingBox()).toEqual(footerBox);
});

test(
  "composer.background-session-publications-keep-search-focus",
  tags,
  async ({
    state,
    page,
  }) => {
    const selected = await state.native<{ id: string }>("/session", "POST", {
      title: "Keep search focused",
    });
    const other = await state.native<{ id: string }>("/session", "POST", {
      title: "Background session before publication",
    });
    await openSession(state, page, selected.id);
    const search = page.getByRole("searchbox", {
      name: "Search sessions by title",
    });
    await search.click();
    await page.keyboard.type("Background session");
    await state.native(`/session/${other.id}`, "PATCH", {
      title: "Background session after publication",
    });
    await expect(page.getByText("Background session after publication", {
      exact: true,
    })).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.type(" after");
    await expect(search).toHaveValue("Background session after");
  },
);
