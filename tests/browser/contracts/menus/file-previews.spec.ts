// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { previewFrame } from "../../pages/file-paths.ts";
import { contextMenu, pick, rightClick } from "../../pages/menus.ts";
import { filePreviewFiles } from "../../../fixtures/file-previews.ts";
import type { Frame, Page } from "@playwright/test";

// The full Chromium headless mode includes the built-in PDF viewer; the
// headless-shell executable intentionally downloads PDFs instead.
test.use({ profile: "contract-menus-files", channel: "chromium" });

test(
  "menus.2425-file-tabs-serve-images-text-and-pdf-without-session-actions",
  {
    tag: ["@menus", "@isolated"],
  },
  async ({ isolatedState: state, page, context }, info) => {
    await openSession(state, page, "tstv1-otk");
    for (
      const [path, mime] of [
        ["notes/plan.md", "text/plain; charset=utf-8"],
        ["shots/a.svg", "image/svg+xml"],
        ["notes/file.pdf", "application/pdf"],
      ] as const
    ) {
      const link = page.getByRole("button", { name: path, exact: true });
      await rightClick(page, link);
      const menu = contextMenu(page);
      await expect(
        menu.getByRole("menuitem", { name: "Open in new tab", exact: true }),
      ).toBeVisible();
      for (
        const name of [
          "Rename",
          "Move to task...",
          "Fork session",
          "Turn auto-approve off",
          "Archive",
          "Compact",
          "Copy session title",
          "Close session",
          "Delete",
        ]
      ) {
        await expect(menu.getByRole("menuitem", { name, exact: true }))
          .toHaveCount(0);
      }
      if (path.endsWith(".pdf")) {
        await expect(
          menu.getByRole("menuitem", { name: "Open preview", exact: true }),
        ).toHaveCount(0);
      }
      const opened = context.waitForEvent("page");
      const response = context.waitForEvent("response", {
        predicate: (response) => {
          const url = new URL(response.url());
          return url.pathname.endsWith("/api/local-file") &&
            url.searchParams.get("path") === path;
        },
      });
      await pick(page, "Open in new tab");
      const tab = await opened;
      try {
        const served = await response;
        if (path === "notes/plan.md") {
          expect(served.status()).toBe(302);
          await expect(tab).toHaveURL(/\/api\/local-file\/[^/]+\//);
          await expect(tab.locator("#otk-preview p")).toContainText("Line 200");
          expect(
            (await context.request.get(tab.url())).headers()["content-type"],
          )
            .toBe("text/html; charset=utf-8");
          const raw = await context.request.get(tab.url() + "?raw=1");
          expect(raw.headers()["content-type"]).toBe(mime);
          expect(await raw.text()).toBe(filePreviewFiles[path]);
          continue;
        }
        expect(served.status()).toBe(200);
        expect(served.headers()["content-type"]).toBe(mime);
        // The PDF viewer swaps renderer processes, so CDP cannot retain the
        // navigation body's resource ID. Check the exact endpoint bytes via
        // the authenticated request context, then observe its viewer below.
        const bytes = mime === "application/pdf"
          ? await (await context.request.get(served.url())).body()
          : await served.body();
        expect(bytes.toString()).toBe(filePreviewFiles[path]);
        await expect(tab).toHaveURL(/\/api\/local-file\?/);
        if (mime.startsWith("text/")) {
          await expect(tab.locator("body")).toContainText(
            filePreviewFiles[path],
          );
          await expect(tab.locator("script, h1")).toHaveCount(0);
        } else if (mime.startsWith("image/")) {
          await expect(tab.locator("svg")).toHaveAttribute("width", "800");
        } else {
          // Current Chromium hosts its PDF viewer in an extension frame, not
          // an embed exposed in the navigation document.
          await expect.poll(() =>
            tab.frames().some((frame) =>
              frame.url().startsWith("chrome-extension://")
            )
          ).toBe(true);
          const viewer = tab.frames().find((frame) =>
            frame.url().startsWith("chrome-extension://")
          )!;
          await expect(viewer.locator("pdf-viewer")).toBeVisible();
          await info.attach("pdf-viewer-document", {
            body: JSON.stringify({
              html: await viewer.content(),
              frames: tab.frames().map((frame) => frame.url()),
            }),
            contentType: "application/json",
          });
        }
      } finally {
        await tab.close();
      }
    }
  },
);

async function expectRenderedHtml(view: Frame | Page, embedded: boolean) {
  await expect(view.getByRole("heading", { name: "Local HTML" })).toBeVisible();
  await expect(view.getByRole("heading", { name: "Local HTML" }))
    .toHaveCSS("color", "rgb(17, 83, 149)");
  await expect(view.locator("html")).toHaveAttribute(
    "data-script-loaded",
    "true",
  );
  await expect(view.getByRole("img", { name: "Relative drawing" }))
    .toHaveJSProperty("naturalWidth", 800);
  await expect(view.locator(".css-drawing"))
    .toHaveCSS("background-image", /\/shots\/css\.svg/);
  expect(
    await view.evaluate(async (embedded) => ({
      origin: globalThis.origin,
      parentReadable: embedded
        ? parent.location.origin === location.origin
        : true,
      sibling: await fetch("customer-notes.txt").then((response) =>
        response.text()
      ),
    }), embedded),
  ).toEqual({
    origin: new URL(view.url()).origin,
    parentReadable: true,
    sibling: "private sibling data",
  });
}

test(
  "menus.2434-html-preview-and-new-tab-render-relative-assets-and-native-fetch",
  { tag: ["@menus", "@isolated"] },
  async ({ isolatedState: state, page, context }) => {
    await page.setViewportSize({ width: 1700, height: 1250 });
    await openSession(state, page, "tstv1-otk");
    const failedAssets: string[] = [];
    context.on("requestfailed", (request) => {
      if (request.url().includes("/api/local-file/")) {
        failedAssets.push(request.url());
      }
    });
    const link = page.getByRole("button", {
      name: "notes/page.html",
      exact: true,
    });
    const cssDrawing = context.waitForEvent("response", {
      predicate: (response) => response.url().endsWith("/shots/css.svg"),
    });
    await rightClick(page, link);
    await pick(page, "Open preview");
    const dialog = page.getByRole("dialog", { name: "page.html", exact: true });
    await previewFrame(dialog);
    const iframe = dialog.locator("iframe.otk-file-preview-frame");
    await expect(iframe).not.toHaveAttribute("sandbox");
    expect((await iframe.boundingBox())!.height).toBeGreaterThan(650);
    await expect.poll(() =>
      page.frames().some((frame) => frame.url().includes("/api/local-file/"))
    ).toBe(true);
    const frame = page.frames().find((frame) =>
      frame.url().includes("/api/local-file/")
    )!;
    expect((await cssDrawing).status()).toBe(200);
    expect(await (await cssDrawing).finished()).toBeNull();
    await expectRenderedHtml(frame, true);
    const view = await context.request.get(frame.url());
    expect(view.headers()["content-security-policy"]).toBeUndefined();
    expect(view.headers()["content-type"]).toBe("text/html; charset=utf-8");
    const sibling = await context.request.get(
      new URL("../customer-notes.txt", frame.url()).href,
    );
    expect(sibling.status()).toBe(200);
    expect(await sibling.text()).toBe("private sibling data");
    await dialog.getByRole("button", { name: "Source", exact: true }).click();
    await expect(dialog.locator("iframe")).toHaveCount(0);
    await expect(dialog.locator(".otk-file-preview-code")).toContainText(
      "<!doctype html>",
    );
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(iframe).toBeVisible();
    await expect(iframe.contentFrame().locator("html")).toHaveAttribute(
      "data-script-loaded",
      "true",
    );
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "notes/page.html:2", exact: true })
      .click();
    await expect(dialog.locator(".otk-file-preview-code")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Preview", exact: true }))
      .toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Source", exact: true }))
      .toHaveCount(0);
    await expect(dialog.locator("iframe")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await rightClick(page, link);
    const opened = context.waitForEvent("page");
    const tabDrawing = context.waitForEvent("response", {
      predicate: (response) => response.url().endsWith("/shots/css.svg"),
    });
    await pick(page, "Open in new tab");
    const tab = await opened;
    try {
      await expect(tab).toHaveURL(/\/api\/local-file\/[^/]+\//);
      expect((await tabDrawing).status()).toBe(200);
      expect(await (await tabDrawing).finished()).toBeNull();
      await expectRenderedHtml(tab, false);
    } finally {
      await tab.close();
    }
    expect(failedAssets).toEqual([]);
  },
);

test(
  "menus.2434-truncated-html-source-still-has-full-rendered-preview",
  { tag: ["@menus", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-otk");
    await page.getByRole("button", { name: "notes/large.html", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "large.html",
      exact: true,
    });
    await previewFrame(dialog);
    await expect(
      dialog.locator("iframe").contentFrame().getByRole("heading", {
        name: "Truncated HTML source",
      }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Source", exact: true }).click();
    await expect(dialog.locator(".otk-file-preview-code"))
      .toContainText("Truncated HTML source");
    await expect(dialog.locator("iframe")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(
      dialog.locator("iframe").contentFrame().getByRole("heading", {
        name: "Truncated HTML source",
      }),
    ).toBeVisible();
  },
);

test(
  "menus.2425-file-and-image-previews-fill-the-editor-frame-and-preserve-pan",
  {
    tag: ["@menus", "@isolated"],
  },
  async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1700, height: 1250 });
    await openSession(state, page, "tstv1-otk");
    await rightClick(page, ".otk-prompt-actions", true);
    await pick(page, "Edit prompt");
    const editor = await previewFrame(page.locator("dialog[open]"));
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "notes/plan.md", exact: true })
      .click();
    const text = page.getByRole("dialog", { name: "plan.md", exact: true });
    const textFrame = await previewFrame(text);
    await expect(text.locator("iframe")).toBeVisible();
    await text.getByRole("button", { name: "Source", exact: true }).click();
    expect(textFrame.width).toBeCloseTo(editor.width, 1);
    expect(textFrame.height).toBeCloseTo(editor.height, 1);
    const textScroll = text.locator(".otk-file-preview-code");
    expect((await textScroll.boundingBox())!.height).toBeGreaterThan(650);
    expect(await textScroll.evaluate((el) => el.scrollHeight > el.clientHeight))
      .toBe(true);
    await textScroll.evaluate((el) => el.scrollTop = el.scrollHeight);
    await expect(textScroll).toContainText("Line 200");
    await expect(
      text.getByRole("button", { name: "Open in new tab", exact: true }),
    ).toHaveCount(1);
    await info.attach("file-preview-editor-frame", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "shots/a.svg", exact: true })
      .click();
    const image = page.getByRole("dialog", { name: "a.svg", exact: true });
    const imageFrame = await previewFrame(image);
    expect(imageFrame.width).toBeCloseTo(editor.width, 1);
    expect(imageFrame.height).toBeCloseTo(editor.height, 1);
    const viewport = image.locator(".otk-image-viewport");
    expect((await viewport.boundingBox())!.height).toBeGreaterThan(650);
    await expect(image.locator("img")).toHaveJSProperty("naturalHeight", 2400);
    expect((await image.locator("img").boundingBox())!.height)
      .toBeLessThanOrEqual((await viewport.boundingBox())!.height);
    await expect(
      image.getByRole("button", { name: "Open in new tab", exact: true }),
    ).toHaveCount(1);
    await info.attach("image-preview-editor-frame", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await image.getByRole("button", { name: "Actual size", exact: true })
      .click();
    await expect(viewport).toHaveAttribute("data-zoomed");
    await expect.poll(() =>
      viewport.evaluate((el) => el.scrollHeight > el.clientHeight)
    ).toBe(true);
    await expect(image.getByRole("scrollbar", { name: "Vertical scroll" }))
      .toBeVisible();
    const bounds = (await viewport.boundingBox())!;
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.down();
    await expect(viewport).toHaveAttribute("data-panning");
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2 - 100,
    );
    await page.mouse.up();
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await image.getByRole("button", { name: "Fit", exact: true }).click();
    await expect(viewport).not.toHaveAttribute("data-zoomed");
    await page.keyboard.press("Escape");
  },
);
