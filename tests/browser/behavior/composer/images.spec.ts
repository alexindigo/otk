// SPDX-License-Identifier: LGPL-3.0-only
import { editorBox, expectPrompt } from "../../support/prompt.ts";
import type { Locator, Page } from "@playwright/test";
import {
  expectPrimaryBlocked,
  send as composerSend,
} from "../../pages/primary-action.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  chips,
  completeUpload,
  holdUploads,
  messages,
  pendingChips,
  prompt,
  reply,
  upload,
} from "../../pages/composer.ts";
import { scrollTranscript, wheelTranscript } from "../../pages/transcript.ts";

async function replaceLeadingText(box: Locator, text: string) {
  await box.locator("[data-prompt-run]").first().evaluate((element) => {
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    const selection = element.ownerDocument.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await box.pressSequentially(text);
}

async function expectDraftImage(
  page: Page,
  name: string,
  url: string,
  width: number,
) {
  const pill = chips(page);
  await expect(pill.locator("img")).toHaveCount(0);
  await pill.getByRole("button", { name: `@${name}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  const image = dialog.getByRole("img", { name, exact: true });
  await expect(image).toHaveAttribute("src", url);
  await expect(image).toHaveJSProperty("naturalWidth", width);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

test("composer.draft-image-opens-shared-preview-and-removes-locally", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Draft image preview",
  });
  const bytes =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";
  const attach = (name: string) =>
    upload(page, [{ name, mime: "image/png", bytes }]);
  await openSession(state, page, session.id);
  await prompt(page).fill("Keep this text");
  await attach("draft.png");
  const chip = chips(page);
  const label = chip.getByRole("button", { name: "@draft.png", exact: true });
  const dialog = page.getByRole("dialog", { name: "draft.png" });

  await expect(chip.locator("img")).toHaveCount(0);
  await label.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("In your draft", { exact: true }))
    .toBeVisible();
  const image = dialog.getByRole("img", { name: "draft.png" });
  await expect(image).toHaveAttribute("src", `data:image/png;base64,${bytes}`);
  await expect(image).toHaveJSProperty("naturalWidth", 1);
  for (const name of ["Fit", "Zoom in", "Zoom out", "Actual size"]) {
    await expect(dialog.getByRole("button", { name, exact: true }))
      .toBeEnabled();
  }
  await expect(dialog.getByText("Open in new tab", { exact: true }))
    .toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add to prompt" }))
    .toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // Inline atoms keep keyboard focus in the text surface, not a tray tab stop.
  await expect(prompt(page)).toBeFocused();

  // Drafts restores the bytes after a reload, not from history or a new upload.
  await page.reload();
  await prompt(page).focus();
  await chip.locator(".otk-prompt-pill-lead").click();
  await expect(image).toHaveAttribute("src", `data:image/png;base64,${bytes}`);
  await page.keyboard.press("Escape");
  // The icon forwards through the native open button and explicitly focuses it.
  await expect(label).toBeFocused();
  await label.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Remove from prompt" }).click();
  await expect(chip).toHaveCount(0);
  await expect(dialog).toBeHidden();
  await expectPrompt(prompt(page), "Keep this text ");

  await attach("remove-with-x.png");
  await chip.getByRole("button", {
    name: "Remove @remove-with-x.png",
    exact: true,
  })
    .click();
  await expect(chip).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectPrompt(prompt(page), "Keep this text  ");
});

test(
  "composer.images-paste-drop-unique-chip-native-original-dialog-and-recall",
  { tag: "@composer" },
  async ({ state, page }) => {
    test.setTimeout(120_000);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Image review",
    });
    const other = await state.native<{ id: string }>("/session", "POST", {
      title: "Other draft",
    });
    const frames = await wire(page);
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await openSession(state, page, session.id);
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 400;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#234651";
      ctx.fillRect(0, 0, 640, 400);
      ctx.fillStyle = "#7fc8b8";
      ctx.fillRect(40, 40, 240, 240);
      ctx.fillStyle = "#f2c16d";
      ctx.beginPath();
      ctx.arc(440, 160, 100, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.font = "24px sans-serif";
      ctx.fillText("Image review · 640 × 400", 40, 350);
      return canvas.toDataURL("image/png");
    });
    const add = (kind: "paste" | "drop", name: string) =>
      upload(
        page,
        [{ name, bytes: image.split(",")[1], mime: "image/png" }],
        kind,
      );
    const reveal = async (id: string) => {
      await page.locator("[data-panel-view=timeline]").click();
      await page.locator(`[data-timeline-prompt="${id}"] .otk-timeline-reveal`)
        .click();
      const bubble = page.locator(`[data-message="${id}"] .otk-user-bubble`);
      await expect(bubble).toBeFocused();
      await expect.poll(() =>
        bubble.evaluate((element) => {
          const box = element.getBoundingClientRect(),
            pane = document.querySelector(".otk-messages")!
              .getBoundingClientRect();
          return box.top >= pane.top - .5 && box.bottom <= pane.bottom + .5;
        })
      ).toBe(true);
    };
    const imageMessages = async (count: number) => {
      await expect.poll(async () =>
        (await messages(state, session.id)).filter((row) =>
          row.info.role === "user" && row.parts.some((p) => p.type === "file")
        ).length
      ).toBe(count);
      for (
        const row of (await messages(state, session.id)).filter((row) =>
          row.info.role === "user"
        )
      ) {
        expect(row.parts.filter((p) => p.type === "file").map((p) => p.url))
          .toEqual([image]);
        await reveal(row.info.id);
        const thumb = page.locator(
          `[data-message="${row.info.id}"] .otk-file-image img`,
        );
        await expect(thumb).toHaveCount(1);
        await expect.poll(() =>
          thumb.evaluate((img) => ({
            complete: (img as HTMLImageElement).complete,
            width: (img as HTMLImageElement).naturalWidth,
            src: (img as HTMLImageElement).src,
          }))
        ).toEqual({ complete: true, width: 640, src: image });
      }
      await page.locator("[data-panel-view=sessions]").click();
      // A reveal pauses following even if already at bottom. Preserve the actual
      // downward-wheel intent before converging on the live measured range.
      await wheelTranscript(page, 100000);
      await scrollTranscript(page, true);
    };
    await prompt(page).fill("What is in this image?");
    await add("paste", "sample.png");
    await expect(chips(page)).toHaveCount(1);
    await expect(pendingChips(page)).toHaveCount(0);
    await expectPrompt(prompt(page), "What is in this image?@sample.png ");
    await expectDraftImage(page, "sample.png", image, 640);
    await replaceLeadingText(prompt(page), "Edited question");
    await page.getByRole("button", { name: "Edit prompt", exact: true })
      .click();
    await replaceLeadingText(editorBox(page), "Describe these shapes.");
    await page.locator(".otk-editor footer button").last().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expectDraftImage(page, "sample.png", image, 640);
    await openSession(state, page, other.id);
    await expect(chips(page)).toHaveCount(0);
    await openSession(state, page, session.id);
    await expectPrompt(prompt(page), "Describe these shapes.@sample.png ");
    await expectDraftImage(page, "sample.png", image, 640);
    await state.queue(["The image contains a square and a circle."]);
    await composerSend(page).click();
    await reply(
      state,
      page,
      session.id,
      "The image contains a square and a circle.",
    );
    const user = (await messages(state, session.id)).find((row) =>
      row.info.role === "user"
    )!;
    expect(user.parts.filter((p) => p.type === "file").map((p) => p.url))
      .toEqual([image]);
    expect(
      user.parts.filter((p) => p.type === "text").some((p) =>
        p.text?.includes("[Image")
      ),
    ).toBe(false);
    await reveal(user.info.id);
    await expect(page.locator(`[data-message="${user.info.id}"] .otk-text`))
      .toHaveText("Describe these shapes.@sample.png");
    await expect(chips(page)).toHaveCount(0);
    const source = page.locator(
      `[data-message="${user.info.id}"] .otk-file-image`,
    );
    await source.click();
    const original = page.locator("dialog[open] .otk-image-view img");
    await expect.poll(() =>
      original.evaluate((img) => (img as HTMLImageElement).naturalWidth)
    ).toBe(640);
    await expect(original).toHaveAttribute("src", image);
    await expect(page.locator("dialog[open] h2")).toHaveCount(1);
    await expect.poll(async () => {
      const a = await source.locator("img").boundingBox(),
        b = await original.boundingBox();
      return !!a && !!b && b.width > a.width &&
        Math.abs(b.width / b.height - 1.6) < .01;
    }).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(source).toBeFocused();
    await page.locator("[data-panel-view=sessions]").click();
    await page.reload();
    await expect.poll(() =>
      page.locator("[data-role=user] .otk-file-image img").evaluate((img) =>
        (img as HTMLImageElement).naturalWidth
      )
    ).toBe(640);
    await add("drop", "second.png");
    await expectDraftImage(page, "second.png", image, 640);
    await expect(composerSend(page)).toBeEnabled();
    await expectPrompt(prompt(page), "@second.png ");
    await state.queue(["Second image received."]);
    await composerSend(page).click();
    await expect(chips(page)).toHaveCount(0);
    await reply(state, page, session.id, "Second image received.");
    const prompts = frames.sent.filter(({ frame }) =>
      frame.method === "session.outbox.enqueue"
    );
    expect(prompts).toHaveLength(2);
    const sent = prompts[1].frame.params!.parts as {
      kind: string;
      text?: string;
    }[];
    expect(sent.filter((p) => p.kind === "file")).toHaveLength(1);
    expect(sent.filter((p) => p.kind === "text").map((p) => p.text))
      .toEqual(["@second.png "]);
    await imageMessages(2);
    await prompt(page).press("ArrowUp");
    await expect(chips(page)).toHaveCount(1);
    await expect(chips(page).locator("button").first())
      .toHaveAccessibleDescription(
        /second\.png$/,
      );
    await expectPrompt(prompt(page), "@second.png ");
    expect(
      frames.sent.filter(({ frame }) => frame.method === "history.attachments"),
    ).toHaveLength(0);
    await state.queue(["Recalled image received."]);
    await composerSend(page).click();
    await reply(state, page, session.id, "Recalled image received.");
    expect(
      frames.sent.filter(({ frame }) => frame.method === "history.attachments"),
    ).toHaveLength(1);
    await imageMessages(3);
    await add("paste", "remove.png");
    await expectDraftImage(page, "remove.png", image, 640);
    await chips(page).getByRole("button", { name: /^Remove/ }).click();
    await expect(chips(page)).toHaveCount(0);
    await expectPrimaryBlocked(composerSend(page), "Write a message");
    await upload(page, [{ name: "notes.txt", bytes: btoa("plain bytes") }]);
    await expect(composerSend(page)).toBeEnabled();
    await state.queue(["File received."]);
    await composerSend(page).click();
    await expect(
      page.locator("[data-role=user] .otk-chip").filter({
        hasText: "notes.txt",
      }),
    ).toBeVisible();
    await reply(state, page, session.id, "File received.");
  },
);

test("composer.pending-image-session-owner-and-removal-fence", {
  tag: "@composer",
}, async ({ state, page }) => {
  const a = await state.native<{ id: string }>("/session", "POST", {
    title: "Pending image",
  });
  const z = await state.native<{ id: string }>("/session", "POST", {
    title: "Independent draft",
  });
  const frames = await wire(page);
  await openSession(state, page, a.id);
  await holdUploads(page);
  const paste = () =>
    upload(page, [{
      name: "pending.png",
      mime: "image/png",
      bytes:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=",
    }], "paste");
  await paste();
  await expect.poll(() =>
    page.evaluate(() => (globalThis as unknown as Window).composerReads.length)
  )
    .toBe(1);
  await expect(pendingChips(page)).toHaveCount(1);
  await expectPrompt(prompt(page), "@pending.png ");
  await openSession(state, page, z.id);
  await prompt(page).fill("Keep this draft");
  await completeUpload(page, 0);
  await expect(chips(page)).toHaveCount(0);
  await expectPrompt(prompt(page), "Keep this draft");
  await openSession(state, page, a.id);
  await expectDraftImage(
    page,
    "pending.png",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=",
    1,
  );
  await chips(page).getByRole("button", { name: /^Remove/ }).click();
  await paste();
  await expect.poll(() =>
    page.evaluate(() => (globalThis as unknown as Window).composerReads.length)
  )
    .toBe(2);
  await expect(chips(page)).toHaveCount(1);
  await chips(page).getByRole("button", { name: /^Remove/ }).click();
  await completeUpload(page, 1);
  await expect(chips(page)).toHaveCount(0);
  await expectPrompt(prompt(page), "  ");
  await expectPrimaryBlocked(composerSend(page), "Write a message");
  expect(
    frames.sent.filter(({ frame }) =>
      frame.method === "session.outbox.enqueue"
    ),
  ).toHaveLength(0);
});
