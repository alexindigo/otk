// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seedSessionTask, taskCrumb } from "../../pages/crumbs.ts";

test.use({ profile: "contract-sessions-tabs" });

for (const control of ["task", "session"] as const) {
  for (const transport of ["delayed", "offline"] as const) {
    test(`sessions.navigation-${control}-${transport}`, {
      tag: ["@sessions", "@contracts", "@isolated"],
    }, async ({ isolatedState: state, page }) => {
      const first = "tstv1-otk", second = "tstv1-second";
      const from = await seedSessionTask(state, first, "Starting task");
      const target = await seedSessionTask(state, second, "Destination task");
      if (control === "task") {
        // D103: task switches require Open destinations in both directions.
        for (const sessionID of [first, second]) {
          await state.product("sessions.opened", { sessionID, opened: true });
        }
      }
      const frames = await wire(page);
      await openSession(state, page, first);
      const click = (id: string, taskID = target.id) =>
        page.locator(
          control === "task"
            ? `[data-tab="${taskID}"]`
            : `[data-session="${id}"]`,
        ).click();
      const transcript = page.getByRole("region", {
        name: "Transcript",
        exact: true,
      });
      // Uninterrupted navigation works in both directions before the fault.
      await click(second);
      await expect(taskCrumb(page, second)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await click(first, from.id);
      await expect(taskCrumb(page, first)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(transcript).toHaveAttribute("aria-busy", "false");

      if (transport === "offline") {
        await page.context().setOffline(true);
        frames.close();
        await expect(page.locator('[data-connection="local"]')).not
          .toHaveAttribute(
            "data-connection-state",
            "connected",
          );
      } else {
        frames.hold((frame, request) =>
          frame.t === "request.result" &&
          (request?.method === "tasks.select" ||
            request?.method === "tasks.destination")
        );
      }
      try {
        await click(second);
        // A URL change alone is not sufficient: the destination owns the pane
        // while its requests are still held (or cannot be sent at all).
        await expect(
          taskCrumb(page, first).and(page.locator('[aria-current="page"]')),
        )
          .toHaveCount(0, { timeout: 3_000 });
        await expect(page.locator(`[data-tab="${target.id}"]`)).toHaveAttribute(
          "aria-selected",
          "true",
          { timeout: 3_000 },
        );
      } finally {
        if (transport === "offline") await page.context().setOffline(false);
        else frames.release();
      }
      await expect(taskCrumb(page, second)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(transcript).toHaveAttribute("aria-busy", "false");
    });
  }
}

test("sessions.navigation-retry-keeps-destination", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const first = "tstv1-otk", second = "tstv1-second";
  await seedSessionTask(state, first, "Starting task");
  const task = await seedSessionTask(state, second, "Destination task");
  // D103: Retry of the original tab intent can only land on an Open member.
  await state.product("sessions.opened", { sessionID: second, opened: true });
  let refused = false;
  await wire(page, (frame) => {
    if (refused || frame.method !== "tasks.select") return frame;
    refused = true;
    // Make the real server return no destination for the first lookup.
    return { ...frame, params: { ...frame.params, id: "missing-task" } };
  });
  await openSession(state, page, first);
  const tab = page.getByRole("tab", { name: task.name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Couldn't load this view.")).toBeVisible();
  await expect(page.getByRole("heading", { name: task.name })).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(taskCrumb(page, second)).toHaveAttribute("aria-current", "page");
  await expect(tab).toHaveAttribute("aria-selected", "true");
});
