// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";

test.use({ profile: "composer-commands" });

test("composer.slash-does-not-offer-internal-control-commands", {
  tag: ["@composer", "@menus", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Public slash commands",
  });
  await openSession(state, page, session.id);
  const input = prompt(page);
  const menu = page.getByRole("listbox", { name: "Prompt completions" });
  await input.fill("/");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /^\/--otk-/ })).toHaveCount(0);
  await input.fill("/compact");
  await expect(menu.getByRole("option", { name: /^\/compact\b/ }))
    .toBeVisible();
});

test("composer.slash-shows-known-commands-before-the-remote-catalog", {
  tag: ["@composer", "@menus", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const frames = await wire(page);
  frames.hold((frame) =>
    frame.t === "catalog.chunk" && frame.kind === "commands"
  );
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Cold slash commands",
  });
  await openSession(state, page, session.id);
  const input = prompt(page);
  const menu = page.getByRole("listbox", { name: "Prompt completions" });
  await input.fill("/");
  await expect.poll(() => frames.held.some(({ frame }) => frame.last === true))
    .toBe(true);
  const known = menu.getByRole("option", { name: /^\/compact\b/ });
  const remote = menu.getByRole("option", { name: /^\/probe\b/ });
  await expect(known).toBeVisible();
  await expect(remote).toHaveCount(0);
  await expect(page.locator(".otk-autocomplete").getByRole("status"))
    .toContainText("Loading commands");
  await page.screenshot({ path: info.outputPath("slash-loading.png") });

  // Keep the same completed query across the catalog publication, without
  // navigating the provisional results.
  await input.fill("/pro");
  await expect(known).toHaveCount(0);
  await expect(menu.getByRole("option").first()).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(remote).toHaveCount(0);
  frames.release();
  await expect(remote).toHaveAttribute("aria-selected", "true");
  await expect(input).toBeFocused();
});

test("composer.palette-separates-loading-from-no-matching-commands", {
  tag: ["@composer", "@menus", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const frames = await wire(page);
  frames.hold((frame) =>
    frame.t === "catalog.chunk" && frame.kind === "commands"
  );
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Cold command palette",
  });
  await openSession(state, page, session.id);
  await expect.poll(() => frames.held.some(({ frame }) => frame.last === true))
    .toBe(true);
  await prompt(page).press("Control+k");
  const search = page.getByRole("textbox", { name: "Find a command" });
  await search.fill("compact");
  await expect(page.locator('[data-command="session.compact"]')).toBeVisible();
  const loading = page.getByRole("status").filter({
    hasText: "Loading commands",
  });
  await expect(loading).toBeVisible();
  await page.screenshot({ path: info.outputPath("palette-loading.png") });
  await search.fill("probe");
  const empty = page.getByText("No matching commands.", { exact: true });
  await expect(empty).toHaveCount(0);
  frames.release();
  await expect(page.locator('[data-command-name="probe"]')).toBeVisible();
  await expect(loading).toHaveCount(0);
  await search.fill("no-matching-command-fixture");
  await expect(empty).toBeVisible();
});
