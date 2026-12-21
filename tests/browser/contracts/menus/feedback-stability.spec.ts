// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import type { Locator, Page } from "@playwright/test";
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-visual-styles" });
const themes = ["otk-dark", "otk-light", "otk-light-stone"];
async function scene(
  page: Page,
  url: string,
  surface: string,
  theme: string,
) {
  await page.goto(`${url}/?scene=feedback-stability&surface=${surface}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(`styleTest.theme(${JSON.stringify(theme)})`);
  await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
}
const expectedFailure = (
  page: Page,
  title: string,
) =>
  expectOtkNotice(page, {
    title,
    reason: /END OF REASON$/,
    kind: "error",
    lifetime: "sticky",
  });
async function boxes(controls: Locator[]) {
  return await Promise.all(controls.map((control) =>
    control.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return [r.x, r.y, r.width, r.height];
    })
  ));
}
function unchanged(before: number[][], after: number[][]) {
  expect(after.length).toBe(before.length);
  for (let index = 0; index < before.length; index++) {
    for (let axis = 0; axis < 4; axis++) {
      expect(Math.abs(after[index][axis] - before[index][axis]))
        .toBeLessThanOrEqual(0.5);
    }
  }
}
async function requiredName(container: Page | Locator) {
  const name = container.locator('input[name="taskName"]');
  await name.fill("");
  await container.getByRole("button", { name: "Save task", exact: true })
    .click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription("Fill in this field.");
  const id = await name.getAttribute("aria-describedby");
  await expect(container.locator(`[id="${id}"]`)).toContainText(
    "Fill in this field.",
  );
  await expect(container.locator("form")).not.toHaveAttribute(
    "aria-busy",
    "true",
  );
  await expect(container.locator(".otk-toast")).toHaveCount(0);
}
for (const theme of themes) {
  for (const field of ["", "taskName"]) {
    test(
      `menus.structured-dialog-controls-stay-fixed-${
        field || "action"
      }-${theme}`,
      { tag: ["@menus", "@isolated", "@visual"] },
      async ({ isolatedState: state, page }, info) => {
        await scene(page, state.url, "dialog", theme);
        const dialog = page.getByRole("dialog", {
          name: "New task",
          exact: true,
        });
        await expect(dialog).toBeVisible();
        const save = dialog.getByRole("button", {
          name: "Save task",
          exact: true,
        });
        const controls = [
          dialog.locator("h2"),
          dialog.locator('input[name="taskName"]'),
          dialog.locator('input[name="description"]'),
          dialog.locator(".otk-action-slot"),
        ];
        if (field) await requiredName(dialog);
        await controls[1].fill("Retained task name");
        await controls[2].fill("Retained description");
        const idle = await boxes(controls);
        await save.click();
        await expect(dialog.locator("form")).toHaveAttribute(
          "aria-busy",
          "true",
        );
        unchanged(idle, await boxes(controls));
        await page.evaluate(`styleTest.fieldFailure(${JSON.stringify(field)})`);
        const { card } = await expectedFailure(page, "Saving task failed");
        await expect(dialog.getByRole("alert")).toHaveCount(1);
        unchanged(idle, await boxes(controls));
        await expect(controls[1]).toHaveValue("Retained task name");
        await expect(controls[2]).toHaveValue("Retained description");
        const failure = await card.boundingBox();
        expect(failure!.y + failure!.height).toBeLessThanOrEqual(
          page.viewportSize()!.height,
        );
        if (field) {
          await expect(controls[1]).not.toHaveAccessibleDescription(
            /END OF REASON/,
          );
          await expect(controls[1]).toHaveAttribute("aria-invalid", "true");
          await info.attach(`stable-dialog-${theme}`, {
            body: await page.screenshot({ fullPage: true }),
            contentType: "image/png",
          });
        }
      },
    );
  }
  test(`menus.structured-inline-controls-stay-fixed-${theme}`, {
    tag: ["@menus", "@isolated", "@visual"],
  }, async ({ isolatedState: state, page }, info) => {
    await scene(page, state.url, "inline", theme);
    const input = page.getByRole("textbox", {
      name: "Rename session",
      exact: true,
    });
    await input.fill("Retained edited name");
    const label = page.locator(
      ".feedback-stability-inline [data-row-title]",
    );
    const controls = [page.getByRole("button", {
      name: "Session actions",
      exact: true,
    })];
    const idle = await boxes(controls);
    await input.press("Enter");
    const pending = page.locator(".otk-rename-pending");
    await expect(pending).toHaveAttribute("aria-busy", "true");
    await expect(pending).toHaveText("Retained edited name");
    await expect(input).toHaveCount(0);
    unchanged(idle, await boxes(controls));
    const pendingBounds = await boxes([label]);
    await page.evaluate('styleTest.fieldFailure("")');
    await expectedFailure(page, "Renaming session failed");
    unchanged(idle, await boxes(controls));
    unchanged(pendingBounds, await boxes([label]));
    await expect(label).toHaveText("Original task");
    await info.attach(`stable-inline-${theme}`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  });
  for (const surface of ["composer", "standalone", "rollback"]) {
    test(`menus.structured-${surface}-controls-stay-fixed-${theme}`, {
      tag: ["@menus", "@isolated", "@visual"],
    }, async ({ isolatedState: state, page }, info) => {
      await scene(page, state.url, surface, theme);
      if (surface !== "standalone") {
        await page.evaluate(
          'styleTest.settleNotice(); styleTest.feedback("clear")',
        );
      }
      const input = promptBox(page),
        primary = page.locator("[data-primary-action]");
      await input.fill("Retained prompt draft");
      const controls = [input, primary];
      const idle = await boxes(controls);
      if (surface !== "standalone") {
        await page.evaluate('styleTest.feedback("pending")');
      } else await primary.click();
      await expect(primary).toHaveAttribute("aria-busy", "true");
      await expect(primary).toHaveAccessibleDescription(
        /Sending|Working|Saving/i,
      );
      unchanged(idle, await boxes(controls));
      await page.evaluate(
        surface === "rollback"
          ? 'styleTest.feedback("clear"); styleTest.failRollback()'
          : surface === "composer"
          ? 'styleTest.feedback("error")'
          : 'styleTest.fieldFailure("")',
      );
      const { card } = surface === "standalone"
        ? await expectedFailure(page, "Saving task failed")
        : await expectOtkNotice(page, {
          title: surface === "rollback"
            ? "Restoring prompts failed"
            : "Sending prompt failed",
          summaryOnlyReason: /END OF REASON$/,
          kind: "error",
          lifetime: "sticky",
        });
      await expect(card.getByRole("alert")).toHaveCount(1);
      await expect(card.locator(".otk-popover-panel:popover-open")).toHaveCount(
        0,
      );
      if (surface === "rollback") {
        const disclosure = page.locator(
          ".otk-revert-group .otk-record-group-toggle",
        );
        await expect(disclosure).toBeVisible();
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        await disclosure.click();
        await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      }
      unchanged(idle, await boxes(controls));
      await expectPrompt(input, "Retained prompt draft");
      if (surface !== "standalone") {
        const group = page.locator(".otk-revert-group");
        if (surface === "rollback") {
          await expect(
            group.getByRole("button", { name: "Retry", exact: true }),
          ).toBeVisible();
          await expect(group.locator(".otk-revert-records")).toContainText(
            "Captured prompt",
          );
          await expect(group.getByRole("alert")).toHaveCount(0);
          unchanged(idle, await boxes(controls));
          await expectPrompt(input, "Retained prompt draft");
        }
        await expect(
          group.getByRole("button", {
            name: "Restore conversation",
            exact: true,
          }),
        ).toBeVisible();
        const record = await group.boundingBox();
        const composer = await input.boundingBox();
        expect(record!.y + record!.height).toBeLessThanOrEqual(composer!.y);
      }
      if (surface === "composer") {
        await info.attach(`stable-composer-${theme}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
      }
    });
  }
  test(`menus.structured-auth-controls-stay-fixed-${theme}`, {
    tag: ["@menus", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await scene(page, state.url, "auth", theme);
    const controls = [
      page.locator(".otk-auth-column h1"),
      page.locator('input[name="taskName"]'),
      page.locator('input[name="description"]'),
      page.locator(".otk-action-slot"),
    ];
    await requiredName(page);
    await controls[1].fill("Retained task name");
    await controls[2].fill("Retained description");
    const idle = await boxes(controls);
    await page.getByRole("button", { name: "Save task", exact: true }).click();
    await expect(page.locator("form")).toHaveAttribute("aria-busy", "true");
    unchanged(idle, await boxes(controls));
    await page.evaluate('styleTest.fieldFailure("taskName")');
    await expectedFailure(page, "Saving task failed");
    unchanged(idle, await boxes(controls));
    await expect(controls[1]).toHaveValue("Retained task name");
    await expect(controls[2]).toHaveValue("Retained description");
    await expect(controls[1]).toHaveAttribute("aria-invalid", "true");
    await expect(controls[1]).not.toHaveAccessibleDescription(/END OF REASON/);
    await controls[1].fill("Corrected task name");
    await expect(controls[1]).not.toHaveAttribute("aria-invalid", "true");
  });
}
