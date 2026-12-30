// SPDX-License-Identifier: LGPL-3.0-only
import { editorBox, expectEditor, expectPrompt } from "../../support/prompt.ts";
import { send } from "../../pages/primary-action.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  chips,
  completeUpload,
  holdUploads,
  messages,
  pasteText,
  pendingChips,
  prompt,
  reply,
  upload,
} from "../../pages/composer.ts";

test(
  "composer.editor-paste-save-cancel-expanded-bytes",
  { tag: "@composer" },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Editor",
    });
    const frames = await wire(page);
    await openSession(state, page, session.id);
    const source = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    await pasteText(page, source);
    await expect(chips(page)).toContainText("Pasted 200 lines");
    await chips(page).locator("button").first().click();
    const editor = page.getByRole("dialog", {
      name: "Edit pasted text",
      exact: true,
    }).locator("textarea[name=editor]");
    await expect(editor).toHaveValue(source);
    await editor.fill(source + "\nedited line");
    await page.locator(".otk-editor footer button").last().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(chips(page)).toContainText("Pasted 201 lines");
    await chips(page).locator("button").first().click();
    const originalEditor = await editor.elementHandle();
    await editor.fill("cancel this");
    await page.keyboard.press("Escape");
    const review = page.getByRole("group", {
      name: "Discard changes?",
      exact: true,
    });
    const keep = review.getByRole("button", {
      name: "Keep editing",
      exact: true,
    });
    await expect(keep).toBeFocused();
    await keep.click();
    await expect(editor).toHaveValue("cancel this");
    await expect(editor).toBeFocused();
    expect(await originalEditor.evaluate((node) => node.isConnected)).toBe(
      true,
    );
    await page.keyboard.press("Escape");
    await expect(keep).toBeFocused();
    await review.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await state.queue(["Expanded paste received."]);
    await send(page).click();
    await expect(chips(page)).toHaveCount(0);
    // insertChip owns a trailing separator; expanding the inline token preserves it.
    const expanded = source + "\nedited line ";
    await expect.poll(async () =>
      (await messages(state, session.id)).some((row) =>
        row.info.role === "user" &&
        row.parts.some((p) => p.type === "text" && p.text === expanded)
      )
    ).toBe(true);
    await reply(state, page, session.id, "Expanded paste received.");
    // Friendly and exact registry spellings share the owner's verbatim text schema.
    const verbatim = '"quoted"  first line\nsecond [Pasted ~201 lines]';
    const wholeEditor = editorBox(page);
    await prompt(page).fill(`/prompt.editor ${verbatim}`);
    await prompt(page).press("Enter");
    await expectEditor(page, verbatim);
    await page.keyboard.press("Escape");
    await expectPrompt(prompt(page), verbatim);
    await prompt(page).fill("/editor surrounding [Pasted ~201 lines]");
    await prompt(page).press("Enter");
    await expectEditor(page, "surrounding [Pasted ~201 lines]");
    await wholeEditor.fill("edited whole prompt");
    await page.locator(".otk-editor footer button").last().click();
    await expectPrompt(prompt(page), "edited whole prompt");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await state.queue(["Whole editor prompt received."]);
    await prompt(page).press("Enter");
    await expect.poll(() =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      )
        .length
    ).toBe(2);
    await expect.poll(async () =>
      (await messages(state, session.id)).filter((row) =>
        row.info.role === "user"
      ).map((row) =>
        row.parts.filter((p) => p.type === "text").map((p) => p.text).join("")
      )
    ).toEqual([expanded, "edited whole prompt"]);
    await expect.poll(async () =>
      JSON.stringify((await state.observe<{ requests: unknown[] }>()).requests)
    ).toContain("edited whole prompt");
    await reply(state, page, session.id, "Whole editor prompt received.");
    await expect(
      page.locator("[data-role=user] .otk-text").filter({
        hasText: "edited whole prompt",
      }),
    ).toHaveText("edited whole prompt");
  },
);

test(
  "composer.editor-late-upload-retains-current-draft",
  { tag: "@composer" },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Editor upload ownership",
    });
    await openSession(state, page, session.id);
    await holdUploads(page);
    await upload(page, [{
      name: "editor-owned.txt",
      bytes: btoa("editor-owned-bytes"),
    }]);
    await expect(pendingChips(page)).toHaveCount(1);
    await expect.poll(() =>
      page.evaluate(() =>
        (globalThis as unknown as Window).composerReads.length
      )
    )
      .toBe(1);
    await page.getByRole("button", { name: "Edit prompt", exact: true })
      .click();
    const editor = editorBox(page);
    await editor.press("Control+Home");
    await editor.pressSequentially("editor before ");
    await editor.press("Control+End");
    await editor.pressSequentially("editor after");
    await completeUpload(page, 0);
    await expect(editor.locator("[aria-busy=true]")).toHaveCount(0);
    await expectPrompt(editor, "editor before [File 1] editor after");
    await page.locator(".otk-editor footer button").last().click();
    await expectPrompt(prompt(page), "editor before [File 1] editor after");
    await state.queue(["Editor attachment received."]);
    await send(page).click();
    await expect.poll(async () =>
      (await messages(state, session.id)).find((row) =>
        row.info.role === "user"
      )?.parts.find((p) => p.filename === "editor-owned.txt")?.url
    ).toBe("data:text/plain;base64," + btoa("editor-owned-bytes"));
    const parts =
      (await messages(state, session.id)).find((row) =>
        row.info.role === "user"
      )!.parts;
    expect(
      parts.some((p) =>
        p.type === "text" && p.text?.includes("editor before") &&
        p.text.includes("editor after")
      ),
    ).toBe(true);
    await reply(state, page, session.id, "Editor attachment received.");
  },
);
