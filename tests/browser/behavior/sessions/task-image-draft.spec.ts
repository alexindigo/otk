// SPDX-License-Identifier: LGPL-3.0-only
import type { Page, TestInfo } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { openWork, revealAcquired } from "../../pages/transcript.ts";

test.use({ profile: "sessions-tasks", timezoneId: "America/Los_Angeles" });

const filename = "composer-before.png";
const panel = (page: Page) => page.locator(".otk-task-images");
const open = (page: Page) =>
  panel(page).getByRole("button", { name: `Open image: ${filename}` });
const add = (page: Page) =>
  panel(page).getByRole("button", { name: `Add to prompt: ${filename}` });
const pills = (page: Page) => page.locator(".otk-prompt-pill");

async function capture(page: Page, info: TestInfo, name: string) {
  if (!process.env.OTK_TASK_IMAGE_CAPTURES) return;
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
  });
  await page.screenshot({
    path: info.outputPath(`${name}.png`),
    animations: "disabled",
    caret: "hide",
  });
}

async function seed(
  state: TestState,
  page: Page,
  info: TestInfo,
  helper = false,
) {
  await page.setViewportSize({ width: 1280, height: 850 });
  await state.product("prefs.set", {
    key: "theme",
    value: process.env.OTK_TASK_IMAGE_THEME ?? "otk-dark",
  });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Composer layout",
  });
  await state.product("tasks.create", {
    name: "Image review",
    directory: state.directory,
    sessions: [id],
  });
  await state.product("layout.patch", {
    rightCollapsed: false,
    rightWidth: 320,
  });
  const visit = (target: string) =>
    openSession(state, page, target, {
      leftCollapsed: false,
      rightCollapsed: false,
    });
  await visit(id);
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(
    panel(page).getByText("No images in this task yet.", { exact: false }),
  )
    .toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const png = (await page.screenshot({ animations: "disabled", caret: "hide" }))
    .toString("base64");
  if (helper) {
    await state.product("prefs.set", { key: "expandDelegation", value: true });
    const v2 = info.project.metadata.nativeVersion === "2.2.6";
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: v2 ? "subagent" : "task",
        input: {
          description: "Check the composer spacing",
          prompt: "Compare the attached screenshots.",
          ...(v2 ? { agent: "explore" } : { subagent_type: "general" }),
        },
      },
    });
    await state.queue(["The toolbar moved 8 px down after the update."]);
  }
  const reply = "I compared the screenshots with the layout.";
  await state.queue([reply]);
  await state.product("session.prompt", {
    sessionID: id,
    mode: "normal",
    parts: [
      {
        kind: "text",
        text: "The composer moved after the update. Compare these screenshots.",
      },
      ...[filename, "composer-after.png", "composer-detail.png"].map((
        name,
      ) => ({
        kind: "file" as const,
        source: "upload" as const,
        name,
        mime: "image/png",
        dataBase64: png,
      })),
    ],
  });
  await expect(open(page).locator("img")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(reply, { exact: true })).toBeVisible({
    timeout: 90_000,
  });
  await expect.poll(() =>
    open(page).locator("img").evaluate(
      (img: HTMLImageElement) => img.naturalWidth,
    )
  ).toBe(1280);
  return { id, visit };
}

// Hold the byte read, not the click or its native reply. A visible pending pill
// while the route is still blocked proves the selected Drafts write came first.
async function holdBytes(page: Page) {
  let release!: () => void, requested!: () => void;
  const response = new Promise<void>((resolve) => release = resolve);
  const seen = new Promise<void>((resolve) => requested = resolve);
  await page.route("**/api/inline-image?*", async (route) => {
    if (route.request().resourceType() === "fetch") {
      requested();
      await response;
    }
    await route.continue();
  });
  return { seen, release };
}

const options = { tag: ["@sessions", "@isolated"] };

test.describe("without hover", () => {
  test.use({ hasTouch: true });

  test("sessions.task-image-add-without-hover", options, async ({
    isolatedState,
    page,
  }, info) => {
    test.setTimeout(180_000);
    await seed(isolatedState, page, info);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches))
      .toBe(true);
    await expect(add(page)).not.toBeFocused();
    await expect(add(page)).toHaveCSS("opacity", "1");
    await capture(page, info, "preview-no-hover");
    await add(page).tap();
    await expect(pills(page).locator("img")).toBeVisible();
  });
});

test(
  "sessions.task-image-draft-preview",
  options,
  async ({ isolatedState, page }, info) => {
    test.setTimeout(180_000);
    await seed(isolatedState, page, info);
    await page.mouse.move(0, 0);
    await expect(add(page)).toHaveCSS("opacity", "0");
    await open(page).focus();
    await page.keyboard.press("Tab");
    await expect(add(page)).toBeFocused();
    await expect(add(page)).toHaveCSS("opacity", "1");
    await expect(add(page)).toHaveAccessibleDescription(
      "Add to prompt - attach this image to your draft in Composer layout.",
    );
    await add(page).hover();
    await expect(
      page.locator(".otk-action-help").filter({ hasText: "Add to prompt" }),
    ).toBeVisible();
    await capture(page, info, "preview-hover");
    const hold = await holdBytes(page);
    try {
      await page.keyboard.press("Enter");
      await expect(pills(page)).toHaveAttribute("aria-busy", "true");
      await hold.seen;
      await expect(add(page)).toBeFocused();
    } finally {
      hold.release();
    }
    await expect(pills(page).locator("img")).toBeVisible();
  },
);

test(
  "sessions.task-image-draft-dialog",
  options,
  async ({ isolatedState: state, page }, info) => {
    test.setTimeout(180_000);
    const { visit, id } = await seed(state, page, info);
    const second = await state.product("session.create", {
      directory: state.directory,
      title: "Selected draft",
    });
    const task =
      (await state.product("tasks.list", { directory: state.directory })).find((
        item,
      ) => item.name === "Image review")!;
    await state.product("tasks.sessions", {
      id: task.id,
      sessions: [id, second.id],
    });
    await visit(second.id);
    await page.getByRole("tab", { name: "Images", exact: true }).click();
    await open(page).click();
    const dialog = page.getByRole("dialog", { name: filename });
    const action = dialog.getByRole("button", {
      name: "Add to prompt",
      exact: true,
    });
    await expect(action).toHaveAccessibleDescription(
      /draft in Selected draft and close the preview/,
    );
    await action.hover();
    await expect(
      page.locator(".otk-action-help").filter({ hasText: "Add to prompt" }),
    ).toBeVisible();
    await capture(page, info, "dialog-hover");
    const hold = await holdBytes(page);
    try {
      await action.click();
      await expect(pills(page)).toHaveAttribute("aria-busy", "true");
      await hold.seen;
      await expect(dialog).toHaveCount(0);
      const composer = page.locator(".otk-prompt-input");
      await expect(composer).toBeFocused();
      await page.keyboard.type("Continue here");
      await expect(composer).toHaveText("Continue here");
    } finally {
      hold.release();
    }
    await expect(pills(page).locator("img")).toBeVisible();
    await visit(id);
    await expect(pills(page)).toHaveCount(0);
    await visit(second.id);
    await expect(pills(page)).toHaveCount(1);
  },
);

test(
  "sessions.task-image-draft-duplicate",
  options,
  async ({ isolatedState, page }, info) => {
    test.setTimeout(180_000);
    await seed(isolatedState, page, info);
    await add(page).focus();
    await page.keyboard.press("Enter");
    await expect(pills(page)).toHaveCount(1);
    await expect(add(page)).toHaveAttribute("aria-disabled", "true");
    await expect(add(page)).toHaveAccessibleDescription(
      /already in your draft/,
    );
    await page.keyboard.press("Enter");
    await open(page).click();
    const dialog = page.getByRole("dialog", { name: filename });
    await expect(dialog.getByRole("button", { name: "Add to prompt" }))
      .toBeDisabled();
    await expect(
      dialog.getByText("This image is already in your draft.", { exact: true }),
    ).toBeVisible();
    await expect(pills(page)).toHaveCount(1);
  },
);

test(
  "sessions.task-image-draft-helper",
  options,
  async ({ isolatedState: state, page }, info) => {
    test.setTimeout(180_000);
    const { id } = await seed(state, page, info, true);
    const children = await state.product("session.children", { sessionID: id });
    expect(children.items).toHaveLength(1);
    await openWork(
      page.locator('.otk-messages [data-role="assistant"]').filter({
        has: page.getByRole("button", {
          name: "Work log: 1 action. Check the composer spacing",
          exact: true,
        }),
      }),
    );
    const card =
      '[data-tool=task]:has(.otk-disclosure-label[title="Check the composer spacing"]) .otk-task-card';
    await revealAcquired(page, card);
    await page.locator(card).click();
    await expect(page.getByRole("button", { name: "Join the conversation" }))
      .toBeVisible();
    await page.getByRole("tab", { name: "Images", exact: true }).click();
    await expect(add(page)).toHaveAttribute("aria-disabled", "true");
    await expect(add(page)).toHaveAccessibleDescription(
      /join the conversation in this helper session first/i,
    );
    await add(page).focus();
    await expect(add(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await open(page).click();
    const dialog = page.getByRole("dialog", { name: filename });
    await expect(dialog.getByRole("button", { name: "Add to prompt" }))
      .toBeDisabled();
    await expect(
      dialog.getByText("Join the conversation in this helper session first.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(pills(page)).toHaveCount(0);
  },
);
