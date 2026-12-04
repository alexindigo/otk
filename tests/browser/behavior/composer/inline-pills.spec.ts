// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { pasteText, prompt, upload } from "../../pages/composer.ts";
import { expectPrompt, selectionOffsets } from "../../support/prompt.ts";

const paste = "x".repeat(2400);
const label = "Pasted 2.4k chars";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";

function promptCheckpoint() {
  // D117: before Send, the per-session prompt record owns the draft and refs.
  return Object.entries(sessionStorage).filter(([key]) =>
    key.startsWith("otk.reload.v1:") && key.includes('/input/["prompts",')
  ).map(([, value]) => value).join("\n");
}

test("composer.reference-pill-reloads-and-sends-the-visible-mention", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const box = prompt(page);
  await box.fill("Read ");
  await pasteText(page, "README.md");
  const reference = box.getByRole("button", {
    name: "@README.md",
    exact: true,
  });
  await expect(reference).toBeVisible();
  await page.reload();
  await expect(reference).toBeVisible();
  await expectPrompt(box, "Read @README.md ");
  const checkpoint = await page.evaluate(promptCheckpoint);
  expect(checkpoint).toContain("README.md");
  expect(checkpoint).not.toContain("dataBase64");
  await state.queue(["Read from the reference."]);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() =>
    frames.sent.find(({ frame }) => frame.method === "session.outbox.enqueue")
      ?.frame
      .params?.parts
  ).toEqual([
    { kind: "text", text: "Read @README.md " },
    {
      kind: "file",
      source: "path",
      path: "README.md",
      mention: { start: 5, end: 15, text: "@README.md" },
    },
  ]);
  await expect(page.locator(".otk-messages")).toContainText(
    "Read from the reference.",
  );
});

test("composer.upload-pill-reloads-by-reference-and-sends-original-bytes", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const box = prompt(page);
  await box.fill("Keep this unsent image");
  const source = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 24;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#315782";
    context.fillRect(0, 0, 24, 24);
    return canvas.toDataURL("image/png");
  });
  const bytes = source.split(",")[1];
  await upload(page, [{ name: "unsent.png", bytes, mime: "image/png" }]);
  const attachment = page.locator(".otk-prompt-tray img");
  await expect(attachment).toHaveAttribute("src", source);
  await page.reload();
  await expect(attachment).toHaveCount(1);
  await expect(attachment).toHaveAttribute("src", source);
  await expectPrompt(box, "Keep this unsent image");
  const checkpoint = await page.evaluate(promptCheckpoint);
  const retainsBody = await page.evaluate(
    (bytes) =>
      [localStorage, sessionStorage].some((store) =>
        Object.values(store).some((value) => value.includes(bytes))
      ),
    bytes,
  );
  expect(retainsBody).toBe(false);
  expect(checkpoint).toMatch(
    /\["upload",\{"draft":"[^"]+","attachment":"[^"]+"/,
  );
  await state.queue(["The original image arrived."]);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() =>
    frames.sent.find(({ frame }) => frame.method === "session.outbox.enqueue")
      ?.frame
      .params?.parts
  ).toEqual([
    { kind: "text", text: "Keep this unsent image" },
    {
      kind: "file",
      source: "upload",
      name: "unsent.png",
      mime: "image/png",
      dataBase64: bytes,
    },
  ]);
  await expect(page.locator(".otk-messages")).toContainText(
    "The original image arrived.",
  );
});

test(
  "composer.only-images-use-the-attachment-tray",
  { tag: "@composer" },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {});
    await openSession(state, page, session.id);
    const box = prompt(page);
    await box.fill("Compare these ");
    await upload(page, [
      { name: "first.png", bytes: png, mime: "image/png" },
      { name: "second.png", bytes: png, mime: "image/png" },
      { name: "notes.pdf", bytes: btoa("%PDF-1.7"), mime: "application/pdf" },
    ]);
    const tray = page.locator(".otk-prompt-tray");
    await expect(tray.locator(".otk-prompt-pill img")).toHaveCount(2);
    await expect(tray.getByRole("button", { name: "Image 1", exact: true }))
      .toBeVisible();
    await expect(tray.getByRole("button", { name: "Image 2", exact: true }))
      .toBeVisible();
    await expect(box.getByRole("button", { name: "[PDF 1]", exact: true }))
      .toBeVisible();
    await expect(box.locator(".otk-prompt-pill")).toHaveCount(1);
    await box.getByRole("button", { name: "Remove [PDF 1]" }).click();
    await expect(box.locator(".otk-prompt-pill")).toHaveCount(0);
    await expect(tray.locator(".otk-prompt-pill")).toHaveCount(2);
  },
);

test("composer.inline-paste-is-one-accessible-atom", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  await openSession(state, page, session.id);
  const box = prompt(page);
  await box.fill("before after");
  await box.press("Home");
  for (const _ of "before ") await box.press("ArrowRight");
  await pasteText(page, paste);
  const pill = box.getByRole("button", { name: label, exact: true });
  await expect(pill).toHaveCount(1);
  await expect(pill).toHaveAttribute("tabindex", "-1");
  await expect(page.locator(".otk-prompt-tray")).toHaveCount(0);
  await expect(box.getByRole("button", { name: `Remove ${label}` }))
    .toBeVisible();
  await box.press("ArrowLeft");
  await box.press("Backspace");
  await expect(pill).toHaveCount(0);
  await expectPrompt(box, "before  after");
  await box.press("Control+z");
  await expect(pill).toHaveCount(1);
  // One step goes from after the atom to before it, not into its label.
  await box.press("ArrowLeft");
  await box.press("Delete");
  await expect(pill).toHaveCount(0);
  await box.press("Control+z");
  await expect(pill).toHaveCount(1);
  await box.press("Control+Shift+z");
  await expect(pill).toHaveCount(0);
});

test(
  "composer.mixed-selection-copies-plain-text-and-pastes-without-cloning-pills",
  {
    tag: "@composer",
  },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {});
    await openSession(state, page, session.id);
    const box = prompt(page);
    await box.fill("A ");
    await pasteText(page, paste);
    await box.press("B");
    await expect(box.getByRole("button", { name: label, exact: true }))
      .toHaveCount(1);
    await box.press("Control+a");
    await box.press("Control+c");
    const clipboard = await page.evaluate(async () => {
      const items = await navigator.clipboard.read();
      return {
        types: items.flatMap((item) => item.types),
        text: await navigator.clipboard.readText(),
      };
    });
    expect(clipboard).toEqual({ types: ["text/plain"], text: `A ${label} B` });
    await box.press("Control+v");
    await expect(box.getByRole("button", { name: label, exact: true }))
      .toHaveCount(0);
    await expectPrompt(box, `A ${label} B`);
    await box.press("Control+z");
    await expect(box.getByRole("button", { name: label, exact: true }))
      .toHaveCount(1);
  },
);

test("composer.ime-commits-and-undoes-next-to-a-pill", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  await openSession(state, page, session.id);
  const box = prompt(page);
  await pasteText(page, paste);
  const pill = box.getByRole("button", { name: label, exact: true });
  await expect(pill).toHaveCount(1);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", {
      text: "にほん",
      selectionStart: 3,
      selectionEnd: 3,
    });
    await expect(box).toContainText("にほん");
    await cdp.send("Input.insertText", { text: "日本" });
    await expectPrompt(box, `${label} 日本`);
    await expect(pill).toHaveCount(1);
    await box.press("Control+z");
    await expect(box).not.toContainText("日本");
    await expect(pill).toHaveCount(1);
    await box.press("Control+Shift+z");
    await expect(box).toContainText("日本");
  } finally {
    await cdp.detach();
  }
});

test("composer.ime-in-text-and-cancel-keep-native-preedit-out-of-the-draft", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  await openSession(state, page, session.id);
  const box = prompt(page);
  await box.fill("left right");
  await box.press("Home");
  for (const _ of "left ") await box.press("ArrowRight");
  expect(await selectionOffsets(box)).toEqual([5, 5]);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", {
      text: "か",
      selectionStart: 1,
      selectionEnd: 1,
    });
    await expect(box).toContainText("か");
    await cdp.send("Input.imeSetComposition", {
      text: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    await expectPrompt(box, "left right");
    await expect.poll(() => selectionOffsets(box)).toEqual([5, 5]);
    await cdp.send("Input.imeSetComposition", {
      text: "にほん",
      selectionStart: 3,
      selectionEnd: 3,
    });
    await cdp.send("Input.insertText", { text: "日本" });
    await expectPrompt(box, "left 日本right");
    await box.press("Control+z");
    await expectPrompt(box, "left right");
  } finally {
    await cdp.detach();
  }
});

test("composer.unknown-native-input-never-changes-the-draft", {
  tag: "@composer",
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {});
  await openSession(state, page, session.id);
  const box = prompt(page);
  await box.fill("author text");
  await pasteText(page, paste);
  await expectPrompt(box, `author text${label} `);
  const prevented = await box.evaluate((element) =>
    !element.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "futureEditorAction",
        data: "new text",
        cancelable: true,
        bubbles: true,
      }),
    )
  );
  expect(prevented).toBe(true);
  // A non-cancellable browser edit can append native nodes; the next paint
  // replaces the editing surface from the unchanged draft.
  await box.evaluate((element) => {
    element.append("unsafe native text");
    element.dispatchEvent(
      new InputEvent("input", {
        inputType: "futureEditorAction",
        bubbles: true,
      }),
    );
  });
  await expect(box).not.toContainText("unsafe native text");
  await expectPrompt(box, `author text${label} `);
});
