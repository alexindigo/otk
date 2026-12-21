// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import { taskCrumb } from "../../pages/crumbs.ts";
import { settledNativeReply } from "../../pages/transcript.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { samplePng } from "../../pages/inline-images.ts";

test("sessions.upload-shares-image-verdict-and-exact-retry", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await seed(state, "Image recovery");
  await state.product("tasks.create", {
    name: "Image recovery task",
    directory: state.directory,
    sessions: [session.id],
  });
  await openSession(state, page, session.id);
  const requests: string[] = [];
  const readAttachment = (url: URL) =>
    url.pathname.endsWith("/inline-image") &&
    url.searchParams.get("part") === "file:0";
  await page.route(readAttachment, async (route) => {
    requests.push(route.request().url());
    await route.abort("failed");
  });
  await state.queue(["Image received"]);
  const name = "shared-picture.png";
  await state.product("session.prompt", {
    sessionID: session.id,
    mode: "normal",
    parts: [{
      kind: "file",
      source: "upload",
      name,
      mime: "image/png",
      dataBase64: samplePng(72, 48, 1).toString("base64"),
    }],
  });
  await settledNativeReply(state, session.id, "Image received");
  const messages = await state.product("session.messages", {
    sessionID: session.id,
  });
  if (!("items" in messages)) {
    throw new Error("Transcript read was superseded");
  }
  const { items } = messages;
  const attachment = items.flatMap((message) => message.parts)
    .find((part) => part.kind === "file" && part.name === name);
  expect(attachment?.kind).toBe("file");
  if (attachment?.kind !== "file" || !attachment.picture) {
    throw new Error("Sent image is missing its native attachment reference");
  }
  const endpoint = new URL("/api/inline-image", state.url);
  endpoint.search = new URLSearchParams({
    session: session.id,
    message: attachment.picture.messageID,
    part: attachment.picture.partID,
  }).toString();
  expect(
    await page.evaluate(
      (url) => fetch(url).then(() => true, () => false),
      endpoint.href,
    ),
  ).toBe(false);

  await page.getByRole("tab", { name: "Images", exact: true }).click();
  const panel = page.locator(".otk-task-images");
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  const tile = panel.getByRole("button", { name: `Open image: ${name}` });
  await expect(tile.locator("img")).toHaveJSProperty("naturalWidth", 72);
  await tile.click();
  const dialog = page.getByRole("dialog", { name });
  for (const surface of [dialog, transcript]) {
    await expect(surface.getByRole("img", { name, exact: true }))
      .toHaveJSProperty("naturalWidth", 72);
  }
  for (const surface of [dialog, panel, transcript]) {
    await expect(surface.getByText("Image unavailable", { exact: true }))
      .toHaveCount(0);
    await expect(surface.getByRole("button", { name: "Retry", exact: true }))
      .toHaveCount(0);
  }
  expect(requests).toEqual([endpoint.href]);
});

test.use({ profile: "sessions-tasks", timezoneId: "America/Los_Angeles" });

test("sessions.native-inline-image-shares-verdict-with-tile-and-preview", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const inlineSupported = info.project.name !== "oc-1.19.3";
  const session = await seed(state, "Native picture recovery");
  const path = join(state.directory, "native-picture.png");
  await writeFile(path, samplePng(72, 48, 1));
  await state.product("tasks.create", {
    name: "Native picture task",
    directory: state.directory,
    sessions: [session.id],
  });
  await openSession(state, page, session.id);
  let release!: () => void;
  const response = new Promise<void>((resolve) => release = resolve);
  const requests: string[] = [];
  let refuse = true;
  await page.route(
    (url) =>
      url.pathname.endsWith("/inline-image") &&
      url.searchParams.get("part")?.startsWith("tool:") === true,
    async (route) => {
      requests.push(route.request().url());
      await response;
      if (refuse) await route.abort("failed");
      else await route.continue();
    },
  );
  try {
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: { name: "read", input: { path, filePath: path } },
    });
    await state.queue(["Native picture read"]);
    await state.product("session.prompt", {
      sessionID: session.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Read the test image" }],
    });
    await expect(page.getByText("Native picture read", { exact: true }))
      .toBeVisible();
    await page.getByRole("tab", { name: "Images", exact: true }).click();
    const panel = page.locator(".otk-task-images");
    await panel.getByRole("button", { name: "Agent images", exact: true })
      .click();
    const tile = panel.getByRole("button", {
      name: "Open image: native-picture.png",
      exact: true,
    });
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    const work = transcript.getByRole("button", {
      name: /Work log:.*Read native-picture\.png/,
    });
    const rail = page.locator(".otk-right-panel");
    const read = rail.locator('[data-tool="read"]').getByRole("button", {
      expanded: false,
    }).first();
    const inline = rail.getByRole("button", {
      name: /^Open image: .*\/native-picture\.png$/,
    });
    if (inlineSupported) {
      await work.click();
      await read.click();
      await inline.click();
    } else await tile.click();
    const dialog = page.getByRole("dialog", { name: /native-picture\.png$/ });
    await expect(dialog.getByText("Loading image...", { exact: true }))
      .toBeVisible();
    await expect.poll(() => requests.length).toBe(1);
    release();
    for (const surface of [rail, dialog]) {
      await expect(surface.getByText("Image unavailable", { exact: true }))
        .toHaveCount(1);
    }
    await page.keyboard.press("Escape");
    if (inlineSupported) {
      await rail.getByRole("tab", { name: "Images", exact: true }).click();
      await panel.getByRole("button", { name: "Agent images", exact: true })
        .click();
    }
    await expect(panel.getByText("Image unavailable", { exact: true }))
      .toHaveCount(1);
    refuse = false;
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(tile.locator("img")).toHaveJSProperty("naturalWidth", 72);
    await tile.click();
    await expect(dialog.getByRole("img", { name: /native-picture\.png$/ }))
      .toHaveJSProperty("naturalWidth", 72);
    await page.keyboard.press("Escape");
    await work.click();
    const reopened = rail.locator('[data-tool="read"]').getByRole("button", {
      expanded: false,
    });
    if (await reopened.count()) await reopened.first().click();
    if (inlineSupported) {
      await expect(inline.locator("img")).toHaveJSProperty("naturalWidth", 72);
    } else await expect(inline).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(new Set(requests).size).toBe(1);
  } finally {
    release();
  }
});

test("sessions.D103-images-include-an-unopened-helper", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const root = await seed(state, "Image task root");
  const helper = await seed(state, "Unopened image helper", root.nativeID);
  await state.product("tasks.create", {
    name: "Review images",
    directory: state.directory,
    sessions: [root.id],
  });
  await openSession(state, page, root.id, {
    leftCollapsed: false,
    rightCollapsed: false,
  });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  const bytes = await page.screenshot({
    animations: "disabled",
    caret: "hide",
  });
  await state.queue(["Reviewed the helper image."]);
  await state.product("session.prompt", {
    sessionID: helper.id,
    mode: "normal",
    parts: [{
      kind: "file",
      source: "upload",
      name: "helper-review.png",
      mime: "image/png",
      dataBase64: bytes.toString("base64"),
    }],
  });
  await expect(
    page.locator(".otk-task-images").getByRole("button", {
      name: "Open image: helper-review.png",
    }).locator("img"),
  ).toBeVisible({ timeout: 60_000 });
  await expect(taskCrumb(page, helper.id)).toHaveCount(0);
  // The user attachment can index before V1 consumes the queued reply.
  await settledNativeReply(state, helper.id, "Reviewed the helper image.");
});

async function expectSharedSelection(option: Locator) {
  await expect(option).toHaveAttribute("aria-pressed", "true");
  await expect(option).toHaveAttribute("data-otk-selection", "horizontal");
  const paint = await option.evaluate((node) => {
    const style = getComputedStyle(node);
    const underline = getComputedStyle(node, "::after");
    return [
      underline.height,
      underline.backgroundColor,
      style.color,
      style.backgroundColor,
    ];
  });
  expect(paint[0]).toBe("2px");
  expect(paint[1]).toBe(paint[2]);
  expect(paint[3]).not.toBe("rgba(0, 0, 0, 0)");
}

test("sessions.task-images-source-filter-preview-and-reveal", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 850 });
  await state.product("prefs.set", { key: "theme", value: "otk-dark" });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  const first = await state.native<{ id: string }>("/session", "POST", {
    title: "Composer layout",
  });
  const second = await state.native<{ id: string }>("/session", "POST", {
    title: "Panel history",
  });
  const third = await state.native<{ id: string }>("/session", "POST", {
    title: "No images",
  });
  const task = await state.product("tasks.create", {
    name: "Image review",
    directory: state.directory,
    sessions: [first.id],
  });
  await state.product("layout.patch", {
    rightCollapsed: false,
    rightWidth: 320,
  });
  await openSession(state, page, first.id, {
    leftCollapsed: false,
    rightCollapsed: false,
  });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  const panel = page.locator(".otk-task-images");
  await expectSharedSelection(
    panel.getByRole("button", { name: "Your images", exact: true }),
  );
  await expect(panel.getByText("No images in this task yet.", { exact: false }))
    .toBeVisible();
  // A real app capture supplies a useful, nontrivial image with scrollable actual size.
  await page.evaluate(() => document.fonts.ready);
  const screenshot = await page.screenshot({
    animations: "disabled",
    caret: "hide",
  });
  const png = screenshot.toString("base64"),
    pngPath = join(state.directory, "agent-preview.png");
  await writeFile(pngPath, screenshot);
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    chunks: [],
    tool: { name: "read", input: { path: pngPath, filePath: pngPath } },
  });
  await state.queue(["I compared the screenshot with the layout."]);
  await state.product("session.prompt", {
    sessionID: first.id,
    mode: "normal",
    parts: [
      {
        kind: "text",
        text: "The composer moved after the update. Compare these screenshots.",
      },
      ...["composer-before.png", "composer-after.png", "composer-detail.png"]
        .map((name) => ({
          kind: "file" as const,
          source: "upload" as const,
          name,
          mime: "image/png",
          dataBase64: png,
        })),
    ],
  });
  const firstTile = panel.getByRole("button", {
    name: "Open image: composer-before.png",
  });
  await expect(firstTile.locator("img")).toBeVisible({ timeout: 60_000 });
  await expect.poll(() =>
    firstTile.locator("img").evaluate((image: HTMLImageElement) =>
      image.naturalWidth
    )
  ).toBe(1280);
  const fileFilter = panel.getByRole("searchbox", {
    name: "Filter by file name",
  });
  await fileFilter.fill("missing-file");
  await expect(
    panel.getByText("No images match that file name.", { exact: true }),
  ).toBeVisible();
  await fileFilter.fill("COMPOSER");
  await expect(panel.getByRole("button", { name: /^Open image:/ })).toHaveCount(
    3,
  );
  await fileFilter.clear();
  await expect(firstTile.locator("img")).toBeVisible();
  await expect(panel.locator(".otk-task-image-group header")).toHaveCount(0);
  await expect(
    page.getByText("I compared the screenshot with the layout.", {
      exact: true,
    }),
  ).toBeVisible({ timeout: 60_000 });
  const capture = async (name: string) => {
    await page.mouse.move(0, 0);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
    });
    return page.screenshot({
      path: info.outputPath(`${name}.png`),
      animations: "disabled",
      caret: "hide",
    });
  };
  if (process.env.OTK_TASK_IMAGE_CAPTURES) await capture("one-session-1280");
  await state.product("layout.patch", { leftCollapsed: true });
  await page.setViewportSize({ width: 800, height: 850 });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(firstTile.locator("img")).toBeVisible();
  if (process.env.OTK_TASK_IMAGE_CAPTURES) await capture("one-session-800");
  await page.setViewportSize({ width: 1280, height: 850 });
  await state.product("layout.patch", { leftCollapsed: false });
  await state.product("tasks.sessions", {
    id: task.id,
    sessions: [first, second, third].map(({ id }) => id),
  });
  const held = await state.queue(["I checked every panel capture."], "held");
  // Make the initial twelve-item page genuinely taller than its scrollport.
  await page.setViewportSize({ width: 1280, height: 600 });
  const imageRequests = new Set<string>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname.endsWith("/inline-image") &&
      url.searchParams.get("session") === second.id
    ) {
      imageRequests.add(request.url());
    }
  });
  await state.product("session.prompt", {
    sessionID: second.id,
    mode: "normal",
    parts: [
      {
        kind: "text",
        text: "Here is the panel from yesterday. Keep the toolbar and spacing.",
      },
      ...Array.from(
        { length: 14 },
        (_, n) => ({
          kind: "file" as const,
          source: "upload" as const,
          name: `panel-${String(n + 1).padStart(2, "0")}.png`,
          mime: "image/png",
          dataBase64: png,
        }),
      ),
    ],
  });
  await expect(panel.locator(".otk-task-image-group header").first())
    .toContainText("Panel history", { timeout: 60_000 });
  await expect(panel.getByRole("button", { name: /^Open image: panel-/ }))
    .toHaveCount(12, { timeout: 60_000 });
  await expect(panel.getByText("No images", { exact: true })).toHaveCount(0);
  expect(imageRequests.size).toBeLessThan(12);
  await page.setViewportSize({ width: 1280, height: 850 });
  await expect.poll(() =>
    panel.locator(".otk-task-image-group").first().locator("img").evaluateAll((
      images,
    ) =>
      images.length === 12 &&
      images.every((image) => (image as HTMLImageElement).naturalWidth > 0)
    )
  ).toBe(true);
  const padding = await panel.locator(".otk-task-image-group header").first()
    .evaluate((header) => {
      const box = header.getBoundingClientRect(),
        lamp = header.querySelector('[role="img"]')!.getBoundingClientRect(),
        count = header.lastElementChild!.getBoundingClientRect();
      return {
        left: lamp.left - box.left,
        right: box.right - count.right,
        token: parseFloat(getComputedStyle(header).paddingRight),
      };
    });
  expect(padding.left).toBeGreaterThanOrEqual(padding.token - 0.5);
  expect(padding.right).toBeGreaterThanOrEqual(padding.token - 0.5);
  const tileGeometry = await panel.locator(".otk-task-image-tile").first()
    .evaluate((tile) => {
      const box = tile.getBoundingClientRect();
      return {
        ratio: box.width / box.height,
        ring: getComputedStyle(tile, "::after").boxShadow,
      };
    });
  expect(tileGeometry.ratio).toBeCloseTo(1.6, 2);
  expect(tileGeometry.ring).toContain("0px 0px 0px 1px inset");
  const olderPadding = await panel.getByRole("button", {
    name: "Show 2 older images",
    exact: true,
  }).evaluate((button) => {
    const style = getComputedStyle(button);
    return [
      parseFloat(style.paddingInlineStart),
      parseFloat(style.paddingBlockStart),
    ];
  });
  expect(olderPadding.every((value) => value > 0)).toBe(true);
  if (process.env.OTK_TASK_IMAGE_CAPTURES) await capture("your-images");
  await panel.getByRole("button", { name: /^Open image: panel-/ }).first()
    .click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByText("1 of 17", { exact: true })).toBeVisible();
  for (let n = 0; n < 12; n++) {
    await dialog.getByRole("button", { name: "Next", exact: true }).click();
  }
  await expect(dialog.getByText("13 of 17", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(dialog.getByText("12 of 17", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  for (let n = 0; n < 2; n++) {
    await dialog.getByRole("button", { name: "Next", exact: true }).click();
  }
  await expect(dialog.getByText("15 of 17", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Show message", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  const prompt = page.locator(".otk-message").filter({
    hasText: "The composer moved after the update. Compare these screenshots.",
  }).first();
  await expect(prompt).toBeInViewport();
  await panel.getByRole("button", { name: "Agent images", exact: true })
    .click();
  await expectSharedSelection(
    panel.getByRole("button", { name: "Agent images", exact: true }),
  );
  await panel.getByRole("searchbox", { name: "Filter by file name" }).fill(
    "preview",
  );
  const tile = panel.getByRole("button", {
    name: "Open image: agent-preview.png",
  });
  await expect(tile.locator("img")).toBeVisible({ timeout: 60_000 });
  await expect.poll(() =>
    tile.locator("img").evaluate((image: HTMLImageElement) =>
      image.naturalWidth
    )
  ).toBe(1280);
  await page.setViewportSize({ width: 800, height: 850 });
  await state.product("layout.patch", { leftCollapsed: true });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(tile).toBeVisible();
  if (process.env.OTK_TASK_IMAGE_CAPTURES) await capture("agent-filter");
  // The current panel host docks at 800 px and becomes a sheet at 600 px.
  // Exercise that actual sheet without changing the shared host breakpoint.
  await page.setViewportSize({ width: 600, height: 850 });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(page.getByRole("button", { name: "Back to conversation" }))
    .toBeVisible();
  await expect(tile.locator("img")).toBeVisible();
  const sheetBounds = await panel.boundingBox();
  expect(sheetBounds!.width).toBeGreaterThan(500);
  await page.setViewportSize({ width: 1280, height: 850 });
  await state.product("layout.patch", { leftCollapsed: false });
  await tile.click();
  dialog = page.getByRole("dialog", { name: "agent-preview.png" });
  await expect(dialog.getByText("1 of 1", { exact: true })).toBeVisible();
  await expectSharedSelection(
    dialog.getByRole("button", { name: "Fit", exact: true }),
  );
  await expect(
    dialog.getByText("Command unavailable in the current context", {
      exact: true,
    }),
  ).toHaveCount(0);
  const image = dialog.locator(".otk-image-viewport img"),
    viewport = dialog.locator(".otk-image-viewport");
  await expect.poll(() =>
    image.evaluate((img: HTMLImageElement) => img.naturalWidth)
  ).toBe(1280);
  await dialog.getByRole("button", { name: "Actual size", exact: true })
    .click();
  await expectSharedSelection(
    dialog.getByRole("button", { name: "Actual size", exact: true }),
  );
  await expect.poll(() =>
    image.evaluate((img) => img.getBoundingClientRect().width)
  ).toBe(1280);
  await dialog.getByRole("button", { name: "Zoom in", exact: true }).click();
  const iconGaps = await dialog.getByRole("button", {
    name: "Zoom in",
    exact: true,
  }).evaluate((button) => {
    const box = button.getBoundingClientRect(),
      icon = button.querySelector("svg")!.getBoundingClientRect();
    return [
      icon.left - box.left,
      box.right - icon.right,
      icon.top - box.top,
      box.bottom - icon.bottom,
    ];
  });
  expect(Math.max(...iconGaps) - Math.min(...iconGaps)).toBeLessThanOrEqual(1);
  await expect.poll(() =>
    image.evaluate((img) => img.getBoundingClientRect().width)
  ).toBe(1600);
  await dialog.getByRole("button", { name: "Zoom out", exact: true }).click();
  await expect.poll(() =>
    image.evaluate((img) => img.getBoundingClientRect().width)
  ).toBe(1280);
  await dialog.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect.poll(() =>
    image.evaluate((img) => img.getBoundingClientRect().width)
  ).toBe(1600);
  const bounds = await viewport.boundingBox();
  expect(bounds).toBeTruthy();
  await page.mouse.move(
    bounds!.x + bounds!.width * 0.7,
    bounds!.y + bounds!.height * 0.7,
  );
  await page.mouse.down();
  await page.mouse.move(
    bounds!.x + bounds!.width * 0.3,
    bounds!.y + bounds!.height * 0.3,
  );
  await page.mouse.up();
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(0);
  // A refreshed task-image group changes the dialog context, not the image.
  // The existing zoom and pan must survive that publication.
  await state.product("session.rename", {
    sessionID: first.id,
    title: "Composer layout updated",
  });
  await expect(dialog.getByText("Composer layout updated", { exact: true }))
    .toBeVisible();
  await expect.poll(() =>
    image.evaluate((img) => img.getBoundingClientRect().width)
  ).toBe(1600);
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(0);
  const link = dialog.getByRole("link", { name: "Open in new tab" });
  await expect(link).toHaveAttribute("target", "_blank");
  const opened = page.waitForEvent("popup");
  await link.click();
  const tab = await opened;
  await tab.waitForLoadState();
  await expect(tab.locator("img")).toBeVisible();
  await tab.close();
  if (process.env.OTK_TASK_IMAGE_CAPTURES) await capture("dialog-zoom");
  await dialog.getByRole("button", { name: "Fit", exact: true }).click();
  expect(await image.evaluate((img) => img.getBoundingClientRect().width))
    .toBeLessThan(1280);
  await dialog.getByRole("button", { name: "Show message", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await state.release(held.gate);
  // Transcript attachments use data sources rather than the lazy task route.
  // The shared dialog must open those in a real, inert image tab as well.
  const transcriptImage = page.locator(".otk-transcript-viewport").getByRole(
    "button",
    { name: "Open image: composer-before.png", exact: true },
  );
  await transcriptImage.click();
  const attachedDialog = page.getByRole("dialog", {
    name: "composer-before.png",
    exact: true,
  });
  const dataPopup = page.waitForEvent("popup");
  await attachedDialog.getByRole("button", {
    name: "Open in new tab",
    exact: true,
  }).click();
  const dataTab = await dataPopup;
  await expect.poll(() =>
    dataTab.locator("img").evaluate((image: HTMLImageElement) =>
      image.naturalWidth
    )
  ).toBe(1280);
  expect(await dataTab.evaluate(() => globalThis.opener)).toBeNull();
  await dataTab.close();
  await page.keyboard.press("Escape");
  await expect(attachedDialog).toHaveCount(0);
});
