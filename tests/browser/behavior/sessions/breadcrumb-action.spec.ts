// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "sessions-tasks" });

test("sessions.breadcrumb-primary-action-precedes-the-trail", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const assigned = await seed(state, "Assigned session");
  const external = await seed(state, "Discovered session");
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Existing task",
    sessions: [assigned.id],
  });
  await openSession(state, page, assigned.id);
  const row = page.locator(".otk-breadcrumb-row");
  const button = row.getByRole("button", { name: "New session in this task" });
  await expect(button).toHaveText("");
  const geometry = () =>
    row.evaluate((row) => {
      const primary = row.querySelector(".otk-crumb-primary button")!
        .getBoundingClientRect();
      const trail = row.querySelector("nav")!.getBoundingClientRect();
      return {
        start: primary.left - row.getBoundingClientRect().left,
        separation: trail.left - primary.right,
      };
    });
  const original = await geometry();
  expect(original.separation).toBeGreaterThan(0);
  await button.hover();
  await expect(page.getByRole("tooltip")).toContainText(
    "New session in this task",
  );
  await openSession(state, page, external.id);
  await expect(button).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Add to task", exact: true }))
    .toBeVisible();
  const discovered = await geometry();
  expect(discovered.start).toBe(original.start);
  expect(discovered.separation).toBe(original.separation);
});
