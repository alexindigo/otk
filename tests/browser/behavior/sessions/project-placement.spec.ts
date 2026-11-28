// SPDX-License-Identifier: LGPL-3.0-only
// Placement coverage (merge selector):
// projectPlacement from "../../../../packages/protocol/project-placement.ts"
// placeProjectRow from "../../../../packages/client/project-placement.ts"
// projectHierarchy from "../../../../packages/client/inbox.ts"
// createProjectProjection from "../../../../packages/client/project-projection.ts"
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-sessions-sidebar" });

test("sessions.mark-project-with-quiet-archives-inactive-and-back", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { root } = await state.observe<{ root: string }>();
  const directory = `${root}/sidebar/archive-only`;
  const selector = `.otk-project-row[data-project=${
    JSON.stringify(directory)
  }]`;
  const row = page.locator(selector);
  const active = page.locator(`${selector}[data-group=active]`);
  const inactiveSection = page.getByRole("region", {
    name: "Inactive projects",
  });
  const inactive = inactiveSection.locator(selector);

  await page.goto(state.url);
  await expect(active).toBeVisible();
  await expect(row).toHaveAttribute("data-rollup", "none");
  const inbox = (await state.product("inbox.get", {})).inbox;
  expect(
    Object.values(inbox.summaries ?? {}).filter((summary) =>
      summary.topology?.parentDirectory === directory
    ).map((summary) => summary.archived),
  ).toEqual([true, true]);
  const disclosure = page.locator(".otk-inactive-toggle");
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.click();

  await row.locator(".otk-project-menu > button").click();
  await page.getByRole("menuitem", { name: "Mark inactive", exact: true })
    .click();
  await expect.poll(async () =>
    (await state.product("inbox.get", {})).inbox.projects.find((p) =>
      p.directory === directory
    )?.inactive
  ).toBe(true);
  await expect(inactive, "moves to Inactive without reloading").toBeVisible();
  await expect(active).toHaveCount(0);

  await page.reload();
  // Inactive disclosure is tab-local; the project's section is persisted.
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.click();
  await expect(inactive).toBeVisible();
  await expect(active).toHaveCount(0);
  await inactive.locator(".otk-project-menu > button").click();
  await page.getByRole("menuitem", { name: "Mark active", exact: true })
    .click();
  await expect(active).toBeVisible();
  await expect(inactive).toHaveCount(0);
});
