// SPDX-License-Identifier: LGPL-3.0-only
import {
  expectBrowserOperationDiagnostic,
  expectOtkNotice,
} from "../../pages/otk-notice.ts";
import { expectPrompt } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-messages-public-ui" });
test("harness.public-ui-unregistered-extension-fallbacks", {
  tag: ["@harness", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(`${state.url}/?interaction-failures`);
  // NT1 presents unknown parts as native-record rows, not muted paragraphs.
  await expect(
    page.locator('[data-native-record="consumer.unregistered"]').getByText(
      "Unsupported part: consumer.unregistered",
      { exact: true },
    ),
  ).toBeVisible();
  // D74 leaves standalone native records in flow with their own lazy body.
  const record = page.locator('[data-tool="consumer.unregistered"]');
  const toggle = record.getByRole("button", { name: "consumer.unregistered" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(record.locator(".otk-tool-body")).toHaveCount(0);
  await toggle.click();
  await expect(record.locator(".otk-tool-body")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Output truncated.");
  await expect(record.locator(".otk-tool-body")).toContainText(
    "Common output survives an unregistered extension.",
  );
});

for (const draft of [false, true]) {
  test(
    `harness.public-ui-clipboard-refusal-${draft ? "retained-draft" : "reply"}`,
    {
      tag: ["@harness", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${state.url}/?interaction-failures`);
      // 2.256: an async refusal alone can still copy through the fallback.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: () =>
              Promise.reject(
                new DOMException("Write permission denied.", "NotAllowedError"),
              ),
          },
        });
        document.execCommand = () => false;
      });
      await page.locator("[data-dark]").click();
      if (draft) {
        await page.locator(".otk-prompt-input").fill(
          "Retain this unsent input",
        );
      }
      await page.locator(".otk-copy-message").click();
      await expectOtkNotice(page, {
        title: /Copy.*failed/,
        reason: "Write permission denied. The fallback copy also failed.",
        recovery: /Ctrl\+C/,
        kind: "error",
        lifetime: "sticky",
      });
      await expect(page.locator(".otk-message [role=alert]")).toHaveCount(0);
      await expect(page.locator("body")).toContainText(
        "Keep this reply available",
      );
      if (draft) {
        await expectPrompt(page, "Retain this unsent input");
      }
    },
  );
}

test("harness.public-ui-unknown-failure-owned-feedback", {
  tag: ["@harness", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${state.url}/?error-boundaries`);
  await page.locator("[data-login] input[name=username]").fill("consumer");
  await page.locator("[data-login] input[name=password]").fill("test input");
  for (const kind of ["null", "string"]) {
    await page.locator(`[data-${kind}]`).click();
    for (
      const [control, region, title] of [
        ["[data-login] button[type=submit]", "data-login", /Log.*failed/],
        [
          "[data-preferences] input[name=reducedColors]",
          "data-preferences",
          /Saving .*failed/,
        ],
        [
          '[data-command="consumer.failure"]',
          "data-palette",
          "Run failing action failed",
        ],
      ] as const
    ) {
      await page.locator(control).click();
      const { close } = kind === "string"
        ? await expectBrowserOperationDiagnostic(
          page,
          title,
          "Injected failure",
        )
        : await expectOtkNotice(page, {
          title,
          reason: "OTK has no further details",
          kind: "error",
          lifetime: "sticky",
        });
      await expect(page.locator(`[${region}] [role=alert]`)).toHaveCount(0);
      await close.click();
    }
    await expect(page.locator("[data-login] input[name=username]")).toHaveValue(
      "consumer",
    );
    await expect(page.locator("[data-preferences] input[name=reducedColors]"))
      .not.toBeChecked();
  }
});

test("harness.public-ui-server-metadata-formatters-and-output-policy", {
  tag: ["@harness", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(`${state.url}/?metadata-policy`);
  await expect(page.locator("[data-path]")).toHaveText("src\\file.ts");
  await expect(page.locator("[data-format]")).toHaveText(
    "1,234,567 1.2s 1d 1h",
  );
  await expect.poll(() =>
    page.locator("pre").textContent().then(
      (text) => text!.split("\n").length,
    )
  ).toBe(15);
  await expect(page.locator(".otk-output-toggle")).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--font-ui",
      '"Quoted" & <unsafe>',
    );
  });
  await expect.poll(() =>
    page.locator('link[rel="icon"]').getAttribute("href")
      .then((href) => decodeURIComponent(href!).includes("&amp;"))
  ).toBe(true);
  const svg = await page.evaluate(() => {
    const source = decodeURIComponent(
      document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href.split(
        ",",
      )
        .slice(1).join(","),
    );
    const svg = new DOMParser().parseFromString(source, "image/svg+xml");
    return {
      font: svg.querySelector("text")!.getAttribute("font-family"),
      expected: getComputedStyle(document.documentElement).getPropertyValue(
        "--font-ui",
      ).trim(),
      unsafe: svg.querySelectorAll("unsafe,script,parsererror").length,
    };
  });
  expect(svg.font).toBe(svg.expected);
  expect(svg.unsafe).toBe(0);
});
