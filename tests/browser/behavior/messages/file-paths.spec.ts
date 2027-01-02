// SPDX-License-Identifier: LGPL-3.0-only
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "../../fixtures/evidence.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import {
  drawing,
  imagePreview,
  paths,
  plan,
  planLink,
  replyPaths,
  shot,
  startPaths,
  status,
  textPreview,
} from "../../pages/file-paths.ts";
import { pick, rightClick } from "../../pages/menus.ts";
import { cleanup, observe, tabs } from "../../pages/terminal.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";

test(
  "messages.file-path-linked-forms",
  { tag: "@messages" },
  async ({ state, page }) => {
    const id = await replyPaths(state, page);
    await expect(status(page, id)).toHaveAttribute("data-status", "idle");
    await expect(paths(page)).toHaveCount(3);
    for (
      const [label, destination] of [[shot(state), shot(state)], [
        "notes/plan.md:2-3",
        `${state.directory}/notes/plan.md`,
      ], ["the plan", `${state.directory}/notes/plan.md`]]
    ) {
      const link = page.getByRole("button", { name: label, exact: true });
      await expect(link).toHaveAccessibleDescription(
        /^File - open its preview at the referenced line when available\./,
      );
      expect(await link.getAttribute("aria-description")).toContain(
        destination,
      );
    }
    await expect(page.locator(".otk-code-block")).toContainText(shot(state));
    await expect(page.locator(".otk-code-block .otk-path-link")).toHaveCount(0);
  },
);

test(
  "messages.file-path-text-preview",
  { tag: "@messages" },
  async ({ state, page }) => {
    await replyPaths(state, page);
    const link = planLink(page), dialog = await textPreview(page);
    await expect(dialog.locator("iframe")).toBeVisible();
    await dialog.getByRole("button", { name: "Source", exact: true }).click();
    await expect(dialog.locator("code")).toHaveJSProperty("textContent", plan);
    expect(
      await dialog.locator(".otk-code-numbers .is-marked").allTextContents(),
    ).toEqual(["2", "3"]);
    for (
      const label of ["Open in new tab", "Copy path", "Open folder in terminal"]
    ) {
      await expect(
        dialog.getByRole("button", { name: label }),
      ).toBeVisible();
    }
    await expect(dialog.getByRole("button", { name: "Open preview" }))
      .toHaveCount(0);
    const close = dialog.getByRole("button", { name: /^Close / });
    const geometry = await close.evaluate((button) => {
      const control = button.getBoundingClientRect();
      // 2.231: the native dialog is the full-window dismissal frame; the
      // centered Surface is the painted boundary the close button belongs to.
      const frame = button.closest(".otk-surface.is-dialog")!
        .getBoundingClientRect();
      const probe = document.createElement("span");
      probe.style.cssText = "position:absolute;inline-size:var(--control-size)";
      button.append(probe);
      const size = probe.getBoundingClientRect().width;
      probe.remove();
      return {
        height: control.height,
        width: control.width,
        size,
        insetDifference: Math.abs(
          control.top - frame.top -
            (frame.right - control.right),
        ),
      };
    });
    expect.soft(geometry.width).toBeCloseTo(geometry.size, 1);
    expect.soft(geometry.height).toBeCloseTo(geometry.size, 1);
    expect.soft(geometry.insetDifference).toBeLessThanOrEqual(1);
    await expect(close.locator("svg")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(link).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("iframe")).toBeVisible();
    await close.click();
    await expect(link).toBeFocused();
  },
);

test(
  "messages.file-path-image-preview",
  { tag: "@messages" },
  async ({ state, page }) => {
    await replyPaths(state, page);
    const dialog = await imagePreview(state, page);
    const src = await dialog.locator("img").getAttribute("src");
    expect(src).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(Buffer.from(src!.split(",")[1], "base64").toString()).toBe(drawing);
  },
);

test(
  "messages.file-path-other-actions",
  { tag: "@messages" },
  async ({ state, page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const source = "File: `data/blob.bin`";
    const id = await replyPaths(state, page, source);
    // Streaming replies deliberately do not start local file checks.
    await settledNativeReply(state, id, source);
    await expect(status(page, id)).toHaveAttribute("data-status", "idle");
    const link = page.getByRole("button", {
      name: "data/blob.bin",
      exact: true,
    });
    await expect(link).toHaveAccessibleDescription(/^File - show actions for /);
    await link.click();
    const menu = page.getByRole("menu", { name: "Context menu" });
    await expect(menu.getByRole("menuitem").nth(0)).toHaveAccessibleName(
      "Open in new tab",
    );
    await expect(menu.getByRole("menuitem").nth(2)).toHaveAccessibleName(
      "Open folder in terminal",
    );
    await expect(menu.getByRole("menuitem", { name: "Open preview" }))
      .toHaveCount(0);
    await menu.getByRole("menuitem", { name: "Copy path" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`${state.directory}/data/blob.bin`);
  },
);

test("messages.file-path-open-folder-terminal", {
  tag: ["@messages", "@terminal"],
}, async ({ state, page }) => {
  const wire = observe(page);
  const id = await replyPaths(state, page);
  try {
    await planLink(page).click({ button: "right" });
    await page.getByRole("menuitem", {
      name: "Open folder in terminal",
      exact: true,
    }).click();
    await expect(tabs(page)).toHaveCount(1);
    const cd = `cd -- '${state.directory}/notes'`;
    // The shell may have enabled bracketed paste by the time the dock attaches.
    const submitted = [
      `${cd}\r`,
      `\x1b[200~${cd}\x1b[201~\r`,
    ];
    await expect.poll(() => submitted.includes(wire.input.join(""))).toBe(true);
  } finally {
    await cleanup(state, id);
  }
});

test(
  "messages.file-path-checked-once-after-streaming",
  { tag: "@messages" },
  async ({ state, page }) => {
    const requests: string[][] = [];
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).pathname !== "/api/ws") return;
      socket.on("framesent", ({ payload }) => {
        const frame = parseWsTestFrame(payload);
        if (frame.method === "file.stat") requests.push(frame.params.paths);
      });
    });
    const id = await startPaths(state, page);
    const { gate } = await state.controller.call<{ gate: string }>(
      "queueScript",
      {
        lease: state.lease.lease,
        chunks: [
          "`notes/plan.md` `shots/a.svg` `data/blob.bin` `notes/gone.md`",
          ...Array(19).fill(" waiting"),
        ],
        delay: 40,
        gate: "held",
      },
    );
    try {
      await prompt(page, "Stream the paths");
      await expect(status(page, id)).toHaveAttribute("data-status", "busy");
      await expect(page.getByText("notes/plan.md", { exact: true }))
        .toBeVisible();
      expect(requests).toEqual([]);
    } finally {
      await state.release(gate);
    }
    await expect(status(page, id)).toHaveAttribute("data-status", "idle");
    await expect(paths(page)).toHaveCount(3);
    expect(requests).toEqual([[
      "notes/plan.md",
      "shots/a.svg",
      "data/blob.bin",
      "notes/gone.md",
    ]]);
    await page.getByRole("button", { name: "data/blob.bin", exact: true })
      .focus();
    await page.keyboard.press("Tab");
    expect(requests).toHaveLength(1);
  },
);

test(
  "messages.file-path-user-prompt",
  { tag: "@messages" },
  async ({ state, page }) => {
    const id = await startPaths(state, page);
    await state.queue(["Here it is."]);
    const source = `Show  \`${shot(state)}\`\n\n    **as written**`;
    await prompt(page, source);
    const bubble = page.locator(".otk-user-bubble .otk-text");
    await expect(bubble.getByRole("button", { name: shot(state), exact: true }))
      .toBeVisible();
    expect(await bubble.innerText()).toBe(source);
    const dialog = await imagePreview(state, page);
    await expect(dialog.locator("img")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Here it is.", { exact: true })).toBeVisible();
    await expect(status(page, id)).toHaveAttribute("data-status", "idle");
  },
);

test(
  "messages.2465-safe-external-and-local-fragment-links",
  { tag: "@messages" },
  async ({ state, page, context }) => {
    const id = await startPaths(state, page);
    const keyboardHtml =
      '<!doctype html><h1>Keyboard</h1><div id="state"></div><script>document.getElementById("state").textContent = (location.search || "") + (location.hash || "");</script>';
    const symlinkTargetHtml =
      '<!doctype html><link rel="stylesheet" href="theme.css"><h1>Symlinked Demo</h1><div id="state"></div><script>document.getElementById("state").textContent = (location.search || "") + (location.hash || "");</script>';
    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: {
        "atmosphera-keyboard.html": keyboardHtml,
        "real-demo/page.html": symlinkTargetHtml,
        "real-demo/theme.css": "h1 { color: rgb(17, 83, 149); }",
      },
    });
    const symlinkPath = join(state.directory, "linked-demo.html");
    await rm(symlinkPath, { force: true });
    await symlink(join(state.directory, "real-demo/page.html"), symlinkPath);

    const body = [
      [
        "[Try Japanese typing](atmosphera-keyboard.html#ja)",
        "[Japanese query](atmosphera-keyboard.html?lang=ja#ja)",
        "[Raw query html](atmosphera-keyboard.html?raw=1#ja)",
        "[Symlinked demo](linked-demo.html?lang=ja#ja)",
      ].join(", "),
      [
        "[Missing keyboard](missing-keyboard.html#ja)",
        "[Weird relative](weird-dest)",
        "[Slash relative](/weird-path#ja)",
        "[Bare fragment](#ja)",
        "[Bare query](?lang=ja)",
        "[Protocol relative](//example.test/page)",
        "[JS link](javascript:alert(1))",
        "[Triple slash](https:///foo)",
        "[Backslash host](http://\\foo)",
        "[Missing slashes](http:foo)",
        "[Empty mailto](mailto:?subject=hi)",
        "[Hash mailto](mailto:alice@example.test#)",
      ].join(", "),
      "![Bad triple](https:///foo.png) ![Bad backslash](http://\\foo.png) ![Bad bare](http:foo.png)",
      "[External docs](https://example.test/docs#ja), [Mail link](mailto:test@example.test)",
    ].join("\n\n");

    await state.queue([body]);
    await prompt(page, "Show local fragment and external links");
    await settledNativeReply(state, id, body);
    await expect(status(page, id)).toHaveAttribute("data-status", "idle");

    const reply = page.locator(
      '.otk-messages [data-role="assistant"] .otk-text',
    )
      .last();

    // Only the 4 valid local HTML files become .otk-path-link buttons.
    await expect(reply.locator(".otk-path-link")).toHaveCount(4);
    for (
      const label of [
        "Try Japanese typing",
        "Japanese query",
        "Raw query html",
        "Symlinked demo",
      ]
    ) {
      await expect(reply.getByRole("button", { name: label, exact: true }))
        .toBeVisible();
    }

    // Only External docs and Mail link render as a.otk-prose-link.
    const externalLinks = reply.locator(
      'a.otk-prose-link[target="_blank"][rel="noopener noreferrer"]',
    );
    await expect(reply.locator("a")).toHaveCount(2);
    await expect(externalLinks).toHaveCount(2);
    await expect(externalLinks.nth(0)).toHaveText("External docs");
    await expect(externalLinks.nth(0)).toHaveAttribute(
      "href",
      "https://example.test/docs#ja",
    );
    await expect(externalLinks.nth(1)).toHaveText("Mail link");
    await expect(externalLinks.nth(1)).toHaveAttribute(
      "href",
      "mailto:test@example.test",
    );

    // Missing local HTML, non-existent /weird-path#ja, and all invalid links render as plain text.
    for (
      const plain of [
        "Missing keyboard",
        "Weird relative",
        "Slash relative",
        "Bare fragment",
        "Bare query",
        "Protocol relative",
        "JS link",
        "Triple slash",
        "Backslash host",
        "Missing slashes",
        "Empty mailto",
        "Hash mailto",
      ]
    ) {
      await expect(reply).toContainText(plain);
      await expect(reply.locator("a", { hasText: plain })).toHaveCount(0);
      await expect(reply.locator(".otk-prose-link", { hasText: plain }))
        .toHaveCount(0);
      await expect(reply.locator(".otk-path-link", { hasText: plain }))
        .toHaveCount(0);
    }

    // Malformed web inline images render as unavailable with zero <img> elements.
    await expect(reply.locator(".otk-inline-image-unavailable")).toHaveCount(3);
    await expect(reply.locator("img")).toHaveCount(0);

    // Verify each local HTML link in both HTML preview iframe and Open in new tab.
    const localCases = [
      {
        label: "Try Japanese typing",
        dialogName: "atmosphera-keyboard.html",
        expectedState: "#ja",
        urlSuffix: /\/atmosphera-keyboard\.html#ja$/,
        checkCss: false,
      },
      {
        label: "Japanese query",
        dialogName: "atmosphera-keyboard.html",
        expectedState: "?lang=ja#ja",
        urlSuffix: /\/atmosphera-keyboard\.html\?lang=ja#ja$/,
        checkCss: false,
      },
      {
        label: "Raw query html",
        dialogName: "atmosphera-keyboard.html",
        expectedState: "?raw=1#ja",
        urlSuffix: /\/atmosphera-keyboard\.html\?raw=1#ja$/,
        checkCss: false,
      },
      {
        label: "Symlinked demo",
        dialogName: "linked-demo.html",
        expectedState: "?lang=ja#ja",
        urlSuffix: /\/real-demo\/page\.html\?lang=ja#ja$/,
        checkCss: true,
      },
    ] as const;

    for (const item of localCases) {
      const button = reply.getByRole("button", {
        name: item.label,
        exact: true,
      });

      // 1. HTML preview iframe
      await button.click();
      const dialog = page.getByRole("dialog", {
        name: item.dialogName,
        exact: true,
      });
      await expect(dialog).toBeVisible();
      const iframe = dialog.locator("iframe.otk-file-preview-frame");
      await expect(iframe).toBeVisible();
      const frame = iframe.contentFrame();
      await expect(frame.locator("#state")).toHaveText(item.expectedState);
      if (item.checkCss) {
        await expect(frame.getByRole("heading", { name: "Symlinked Demo" }))
          .toHaveCSS("color", "rgb(17, 83, 149)");
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // 2. Open in new tab
      await rightClick(page, button);
      const opened = context.waitForEvent("page");
      await pick(page, "Open in new tab");
      const tab = await opened;
      try {
        await expect(tab).toHaveURL(item.urlSuffix);
        await expect(tab.locator("#state")).toHaveText(item.expectedState);
        if (item.checkCss) {
          await expect(tab.getByRole("heading", { name: "Symlinked Demo" }))
            .toHaveCSS("color", "rgb(17, 83, 149)");
        }
      } finally {
        await tab.close();
      }
    }
  },
);
