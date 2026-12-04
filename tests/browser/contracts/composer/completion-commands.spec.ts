// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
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
