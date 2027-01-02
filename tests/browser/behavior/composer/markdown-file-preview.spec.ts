// SPDX-License-Identifier: LGPL-3.0-only
import type { FrameLocator, Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { replyPaths } from "../../pages/file-paths.ts";
import { settledNativeReply } from "../../pages/transcript.ts";

test.use({ profile: "composer-selection" });
const tags = { tag: ["@composer", "@messages", "@isolated"] };
const markdown = [
  "---",
  "title: Markdown parity",
  "---",
  "# H\u00e9llo Markdown",
  "",
  "# H\u00e9llo Markdown",
  "",
  "| Name | Value |",
  "| --- | --- |",
  "| table cell | yes |",
  "",
  "- [ ] pending",
  "- [x] finished",
  "- [X] complete",
  "",
  "> [!NOTE] A callout",
  "> Nested **formatting** and ==highlight==",
  "",
  "Paragraph starts here",
  "interior paragraph target",
  "and continues here.",
  "",
  "```ts",
  "const first = 1;",
  "const second = 2;",
  "```",
  "",
  "```mermaid",
  "graph TD; A[First]-->B[Second]",
  "```",
  "",
  "$x_i^2$ and $5 and $10",
  "",
  "$$",
  "\\sum_{i=1}^{n} i",
  "$$",
  "",
  "![Relative drawing](./drawing.svg)",
  "",
  "[Other document](./other.md)",
  "[Heading anchor](#h\u00e9llo-markdown)",
  "[External](https://example.test/)",
  "",
  "<script>document.documentElement.dataset.unsafe = 'yes'</script>",
  '<img src="missing.png" onerror="document.documentElement.dataset.unsafe = \'yes\'">',
].join("\n");
const paragraphLine =
  markdown.split("\n").indexOf("interior paragraph target") + 1;
const codeLine = markdown.split("\n").indexOf("const second = 2;") + 1;

async function setup(state: TestState, page: Page) {
  const body =
    `Open \`notes/rich.md\`, \`notes/rich.md:${paragraphLine}\`, or \`notes/rich.md:${codeLine}\`.`;
  const id = await replyPaths(state, page, body, async () => {
    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: {
        "notes/rich.md": markdown,
        "notes/other.md": "# Other document\n\nOther source text.",
        "notes/drawing.svg":
          '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="48"><rect width="72" height="48" fill="orange"/></svg>',
      },
    });
  });
  await settledNativeReply(state, id, body);
  return id;
}
async function openPreview(page: Page, line?: number) {
  await page.getByRole("button", {
    name: `notes/rich.md${line ? ":" + line : ""}`,
    exact: true,
  }).click();
  const dialog = page.getByRole("dialog", { name: "rich.md", exact: true });
  await expect(dialog.locator("iframe")).toBeVisible();
  return { dialog, frame: dialog.locator("iframe").contentFrame() };
}
async function expectMarkdown(frame: FrameLocator) {
  await expect(
    frame.getByRole("heading", { name: "H\u00e9llo Markdown", exact: true }),
  ).toHaveCount(2);
  await expect(frame.locator("#h\u00e9llo-markdown-2")).toBeVisible();
  await expect(frame.getByRole("cell", { name: "table cell", exact: true }))
    .toBeVisible();
  await expect(frame.locator(".front-matter")).toContainText(
    "title: Markdown parity",
  );
  await expect(frame.getByRole("checkbox")).toHaveCount(3);
  await expect(frame.getByRole("checkbox").nth(1)).toBeChecked();
  await expect(frame.getByRole("checkbox").first()).toBeDisabled();
  await expect(frame.locator(".callout-title")).toHaveText("A callout");
  await expect(frame.locator(".callout-body strong")).toHaveText("formatting");
  await expect(frame.locator("mark")).toHaveText("highlight");
  await expect(frame.locator("code[data-highlighted=true]")).toContainText(
    "const second = 2;",
  );
  await expect(frame.locator(".mermaid svg")).toBeVisible();
  await expect(frame.locator(".katex")).toHaveCount(2);
  await expect(frame.getByRole("img", { name: "Relative drawing" }))
    .toHaveJSProperty("naturalWidth", 72);
  await expect(frame.locator("html")).not.toHaveAttribute("data-unsafe");
  await expect(
    frame.locator("script:not([type=module]):not([type='application/json'])"),
  ).toHaveCount(0);
}

test(
  "composer.markdown-file-preview-renders-parity-and-shares-new-tab-source",
  tags,
  async ({ isolatedState: state, page, context }) => {
    test.setTimeout(120_000);
    await setup(state, page);
    const { dialog, frame } = await openPreview(page);
    await expectMarkdown(frame);
    await frame.getByRole("button", { name: "Copy", exact: true }).click();
    await expect(frame.getByRole("button", { name: "Copied", exact: true }))
      .toBeVisible();
    await frame.getByRole("button", { name: "Wrap", exact: true }).click();
    await expect(frame.getByRole("button", { name: "Wrap", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    const opened = context.waitForEvent("page");
    await dialog.getByRole("button", { name: "Open in new tab", exact: true })
      .click();
    const tab = await opened;
    try {
      await expect(tab.locator(".mermaid svg")).toBeVisible();
      await expect(tab.locator(".katex")).toHaveCount(2);
      const raw = new URL(tab.url());
      raw.search = "?raw=1";
      const response = await context.request.get(raw.href);
      expect(await response.text()).toBe(markdown);
      expect(response.headers().etag).toBeTruthy();
      expect(response.headers()["content-type"]).toBe(
        "text/plain; charset=utf-8",
      );
    } finally {
      await tab.close();
    }
    await dialog.getByRole("button", { name: "Source", exact: true }).click();
    await expect(dialog.locator(".otk-file-preview-code code"))
      .toHaveJSProperty("textContent", markdown);
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await frame.getByRole("link", { name: "Heading anchor" }).click();
    await expect(frame.locator("#h\u00e9llo-markdown")).toBeInViewport();
    await frame.getByRole("link", { name: "Other document", exact: true })
      .click();
    const other = page.getByRole("dialog", { name: "other.md", exact: true });
    await expect(other).toBeVisible();
    await expect(
      other.locator("iframe").contentFrame().getByRole("heading", {
        name: "Other document",
      }),
    ).toBeVisible();
    await other.getByRole("button", { name: "Source", exact: true }).click();
    await expect(other.locator("code")).toContainText("Other source text.");
    await other.getByRole("button", { name: "Preview", exact: true }).click();
    await other.locator("iframe").contentFrame().locator("body").click();
    await page.keyboard.press("Escape");
    await expect(other).toHaveCount(0);
  },
);

test(
  "composer.markdown-line-links-highlight-interior-paragraph-and-exact-code-line",
  tags,
  async ({ isolatedState: state, page }) => {
    await setup(state, page);
    const paragraph = await openPreview(page, paragraphLine);
    await expect(paragraph.frame.locator("p.is-line-highlight")).toContainText(
      "interior paragraph target",
    );
    await expect(paragraph.frame.locator("p.is-line-highlight"))
      .toBeInViewport();
    await page.keyboard.press("Escape");
    const code = await openPreview(page, codeLine);
    await expect(
      code.frame.locator(`[data-code-line="${codeLine}"].is-line-highlight`),
    ).toHaveText("const second = 2;");
    await expect(
      code.frame.locator(`[data-code-line="${codeLine}"].is-line-highlight`),
    ).toBeInViewport();
    await expect(code.frame.locator(".is-line-highlight")).toHaveCount(1);
  },
);

test(
  "composer.markdown-preview-reacts-to-theme-and-plugin-disable-preserving-source-choice",
  tags,
  async ({ isolatedState: state, page, context }) => {
    test.setTimeout(120_000);
    const id = await setup(state, page);
    const { dialog, frame } = await openPreview(page);
    await expect(frame.locator(".mermaid svg")).toBeVisible();
    await expect(dialog.locator("iframe")).not.toHaveClass(/is-html/);
    const background = await dialog.locator("iframe").evaluate((node) =>
      getComputedStyle(node).backgroundColor
    );
    expect(background).not.toBe("rgb(255, 255, 255)");
    const diagramId = await frame.locator(".mermaid svg").getAttribute("id");
    await state.product("prefs.set", { key: "theme", value: "otk-light" });
    await expect(frame.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-light",
    );
    await expect(frame.locator(".mermaid svg")).not.toHaveAttribute(
      "id",
      diagramId!,
    );
    await expect(frame.locator("html")).toHaveCSS("color-scheme", "light");
    const settings = await context.newPage();
    try {
      await openSession(state, settings, id);
      await settings.locator(".otk-settings-entry").click();
      const enabled = settings.getByRole("region", {
        name: "Plugins",
        exact: true,
      }).getByRole("checkbox", { name: "Markdown Renderer", exact: true });
      await enabled.uncheck();
      await expect(dialog.locator("iframe")).toHaveCount(0);
      await expect(dialog.locator(".otk-file-preview-code")).toContainText(
        "# H\u00e9llo Markdown",
      );
      await expect(dialog.getByRole("button", { name: "Preview", exact: true }))
        .toHaveCount(0);
      const url = new URL("api/local-file", state.url);
      url.search = new URLSearchParams({
        session: id,
        path: "notes/rich.md",
      }).toString();
      const raw = await context.request.get(url.href);
      expect(raw.status()).toBe(200);
      expect(raw.headers()["content-type"]).toBe("text/plain; charset=utf-8");
      expect(await raw.text()).toBe(markdown);
      await enabled.check();
      await expect(dialog.locator("iframe")).toBeVisible();
      await dialog.getByRole("button", { name: "Source", exact: true }).click();
      await enabled.uncheck();
      await enabled.check();
      await expect(dialog.getByRole("button", { name: "Preview", exact: true }))
        .toBeVisible();
      await expect(dialog.locator("iframe")).toHaveCount(0);
    } finally {
      await settings.close();
    }
  },
);
