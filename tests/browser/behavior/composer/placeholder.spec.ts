// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { promptBox } from "../../support/prompt.ts";

test("composer.empty-placeholder-is-not-editable-content", {
  tag: "@composer",
}, async ({ state, page, context }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Empty draft",
  });
  await openSession(state, page, session.id, {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  const box = promptBox(page);
  await expect(box).toHaveAccessibleName("Prompt");
  const hint = "Ask for a change, @ to add files, / for commands";
  const placeholder = page.getByText(hint, { exact: true });
  for (
    const [theme, name] of [
      ["otk-dark", "dark"],
      ["otk-light", "linen"],
    ]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await box.blur();
    await box.focus();
    await expect(box).toBeFocused();
    await page.screenshot({
      path: info.outputPath(`empty-caret-${name}.png`),
      caret: "initial",
      style: ".otk-prompt-input { caret-animation: manual; }",
    });
    const geometry = await box.evaluate((element) => {
      const selection = document.getSelection();
      if (
        !selection?.isCollapsed || !selection.focusNode ||
        !element.contains(selection.focusNode)
      ) return null;
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      const style = getComputedStyle(element);
      const start = element.getBoundingClientRect().left +
        parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
      return { caret: rect.left, height: rect.height, start };
    });
    expect(geometry, `${name}: focused, collapsed caret in the editor`).not
      .toBeNull();
    expect(geometry!.height).toBeGreaterThan(0);
    expect.soft(
      Math.abs(geometry!.caret - geometry!.start),
      `${name}: caret starts at the content edge`,
    )
      .toBeLessThanOrEqual(1);
    await expect(placeholder).toBeVisible();
    const first = await placeholder.evaluate((element) => {
      const first = document.createRange();
      first.setStart(element.firstChild!, 0);
      first.setEnd(element.firstChild!, 1);
      return first.getBoundingClientRect().left;
    });
    expect(Math.abs(geometry!.caret - first)).toBeLessThanOrEqual(1);
  }

  // The hint is an accessible description, never part of the value.
  await expect(box).toHaveAccessibleDescription(hint);
  expect(await box.ariaSnapshot()).not.toContain(hint);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await box.press("Control+a");
  await box.press("Control+c");
  expect.soft(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "",
  );

  await box.pressSequentially("First words");
  await expect(box).toHaveText("First words");
  await expect(placeholder).toBeHidden();
  await expect(box).toHaveAccessibleName("Prompt");
});
