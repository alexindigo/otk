// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";

test.use({ profile: "contract-sessions-hierarchy" });

test("attention.lamp-hierarchy-session-own-task-subtree-project-tasks", {
  tag: ["@attention", "@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const main = "tstv1-otk";
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "One task across checkouts",
    sessions: [main],
  });
  const scenario = (action: "hold" | "release", sessionID: string) =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      action,
      sessionID,
    });
  await scenario("release", main);
  await scenario("release", "tstv1-blocked");
  await openSession(state, page, main);
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "helper-dispositions",
  });

  const lamp = (selector: string) =>
    page.locator(`${selector} .otk-status-light`);
  const crumb = lamp(`[data-crumb=${main}]`);
  const tab = lamp(`[data-tab="${task.id}"]`);
  const project = lamp(`[data-project="${state.directory}"]`);
  const { entries } = await state.observe<{
    entries: { id: string; directory: string }[];
  }>();
  const directory = entries.find((entry) => entry.id === "tstv1-disp-1")!
    .directory;
  const helperProject = lamp(`[data-project=${JSON.stringify(directory)}]`);
  await expect(crumb).toHaveAttribute("data-state", "working");
  await expect(crumb).not.toHaveAttribute("data-running", "true");
  await expect(crumb.locator(".otk-lamp-orbit")).toHaveCount(0);
  await expect(tab).toHaveAttribute("data-state", "blocked");
  await expect(project).toHaveAttribute("data-state", "blocked");
  // D78/D84: leave only the foreign helper active in the shared task.
  await scenario("release", "tstv1-disp-2");
  await scenario("release", "tstv1-disp-0");
  for (const sessionID of [main, "tstv1-finished", "tstv1-blocked"]) {
    await state.product("sessions.acknowledge", {
      scope: "subtree",
      sessionID,
    });
  }
  await expect(crumb).toHaveAttribute("data-state", "working");
  await expect(crumb).not.toHaveAttribute("data-running", "true");
  await expect(crumb.locator(".otk-lamp-orbit")).toHaveCount(0);
  await expect(crumb).toHaveAttribute("aria-label", "Working");
  await expect(tab).toHaveAttribute("data-state", "working");
  await expect(project).toHaveAttribute("data-state", "working");
  await expect(helperProject).toHaveAttribute("data-state", "working");
  const footer = page.getByRole("button", { name: "Subagents: 1 running" });
  await expect(footer).toBeVisible();

  // Keep the foreign helper held while a fresh browser subscription rebuilds.
  await page.reload();
  for (const light of [tab, project, helperProject]) {
    await expect(light).toBeVisible();
    await expect(light).toHaveAttribute("data-state", "working");
  }
  await expect(crumb).toBeVisible();
  await expect(crumb).toHaveAttribute("data-state", "working");
  await expect(crumb).not.toHaveAttribute("data-running", "true");
  await expect(crumb.locator(".otk-lamp-orbit")).toHaveCount(0);
  await expect(footer).toBeVisible();

  await scenario("release", "tstv1-disp-1");
  await expect(crumb).toHaveAttribute("data-state", "none");
  await expect(crumb).not.toHaveAttribute("data-running", "true");
  await expect(crumb.locator(".otk-lamp-orbit")).toHaveCount(0);
  await expect(crumb).toHaveAttribute("aria-label", "No known activity");
  await expect(tab).toHaveAttribute("data-state", "finished");
  await expect(project).toHaveAttribute("data-state", "none");
  await expect(helperProject).toHaveAttribute("data-state", "finished");
  await expect(footer).toHaveCount(0);
});
