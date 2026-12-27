// SPDX-License-Identifier: LGPL-3.0-only
import { newSessionInTask } from "../../pages/crumbs.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";
import {
  activity,
  collapsed,
  sessionContext,
  visibleOnScreen,
} from "../../pages/sessions.ts";

test.describe("task tabs", () => {
  test.use({ profile: "contract-sessions-tabs" });
  test(
    "sessions.human-task-identity-helper-crumb-attention-sticky-and-reload",
    {
      tag: ["@sessions", "@contracts", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      const root = "tstv1-otk", helper = "tstv1-helper";
      await activity(state, helper, "hold");
      await openSession(state, page, root);
      const assertTask = async () => {
        await expect(page.locator(`[data-tab="${helper}"]`)).toHaveCount(0);
        await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(
          page.getByRole("button", { name: /^Subagents:/ }),
        ).toHaveAccessibleName("Subagents: 1 running");
      };
      await assertTask();
      await expect(page.locator(`[data-crumb="${helper}"]`)).toHaveCount(0);
      await page.getByRole("button", { name: /^Subagents:/ })
        .click();
      await page.locator(`[data-subagent="${helper}"] .otk-subagent-name`)
        .click();
      await expect(page).toHaveURL(new RegExp(`${helper}$`));
      await assertTask();
      await page.reload();
      await assertTask();
      const project = page.locator(
        `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
      );
      await project.locator(".otk-sidebar-lamp-action").click();
      await expect(page).toHaveURL(new RegExp(`${helper}$`));
      await assertTask();
      await openSession(state, page, "tstv1-atmosphera");
      await project.locator(".otk-project-open").click();
      await expect(page).toHaveURL(new RegExp(`${helper}$`));
      await assertTask();
      expect(await state.product("tasks.list", { directory: state.directory }))
        .toEqual([]);
    },
  );
  test(
    "sessions.task-tabs-native-create-rename-order-close-crumbs-meter-draft-and-reload",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      // Navigation takes width before the meter when 4 active crumbs and both
      // sidebars share the header; commit 3 moves the meter and restores 1280px.
      await page.setViewportSize({ width: 1440, height: 1000 });
      await openSession(state, page, "tstv1-otk");
      for (const name of ["Plan", "Execution"]) {
        await page.locator(".otk-task-new").click();
        await page.locator("input[name=taskName]").fill(name);
        await page.locator("dialog button[type=submit]").click();
        await expect(page.locator("dialog[open]")).toHaveCount(0);
        await expect(page.getByRole("tab", { name })).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await promptBox(page).fill(`Start ${name}`);
        await promptBox(page).press("Enter");
        await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
      }
      const tasks = await state.product("tasks.list", {
          directory: state.directory,
        }),
        plan = tasks.find((t) => t.name === "Plan")!,
        exec = tasks.find((t) => t.name === "Execution")!;
      await state.product("tasks.sessions", {
        id: exec.id,
        sessions: ["tstv1-otk", "tstv1-second", ...exec.sessions],
      });
      await activity(state, "tstv1-helper", "hold");
      await activity(state, "tstv1-nested", "hold");
      // The new task's first session is its remembered member (D86).
      // Open the separately assigned original root to exercise its transcript.
      await openSession(state, page, "tstv1-otk");
      await expect(page.locator("[data-crumb=tstv1-otk]")).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(page.locator("[data-crumb=tstv1-helper]")).toBeVisible();
      await expect(page.getByRole("button", { name: /^Subagents:/ }))
        .toHaveAccessibleName("Subagents: 2 running");
      await expect(page.locator(".otk-context-meter")).toHaveAttribute(
        "data-tokens",
        "2670",
      );
      await expect(page.locator(".otk-context-meter")).toHaveAttribute(
        "data-cost",
        "0.125",
      );
      await expect(page.locator(".otk-context-meter")).not.toContainText("%");
      await expect(page.locator(".otk-context-meter")).toHaveAttribute(
        "data-limit-phase",
        "unknown",
      );
      await expect(page.locator(".otk-context-bar")).toBeVisible();
      await expect(page.locator(".otk-context-bar"))
        .not.toHaveAttribute("aria-valuenow", /.+/);
      await page.locator('[data-session="tstv1-helper"]').click();
      await expect(page).toHaveURL(/tstv1-otk\/tstv1-helper$/);
      await expect(page.locator("[data-crumb=tstv1-nested]")).toBeVisible();
      await page.locator('[data-session="tstv1-nested"]').click();
      await expect(page.locator("[data-crumb=tstv1-nested]")).toHaveAttribute(
        "data-depth",
        "2",
      );
      await expect(page).toHaveURL(/tstv1-otk\/tstv1-nested$/);
      await page.locator("[data-crumb=tstv1-helper]").click();
      await page.reload();
      await expect(page.locator("[data-crumb=tstv1-helper]")).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(page.locator(`[data-tab="${exec.id}"]`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.locator("[data-crumb=tstv1-second]")).toHaveCount(0);
      await openSession(state, page, "tstv1-second");
      await expect(page).toHaveURL(/tstv1-second$/);
      await page.locator(`[data-tab="${plan.id}"]`).click();
      await page.locator(`[data-tab="${exec.id}"]`).click();
      await expect(page).toHaveURL(/tstv1-second$/);
      await expect(page.locator("[data-crumb=tstv1-second]")).toHaveAttribute(
        "aria-current",
        "page",
      );
      await promptBox(page).fill("Keep the task draft");
      await page.locator(`[data-tab="${plan.id}"]`).click();
      await expect(page).not.toHaveURL(/tstv1-second$/);
      await page.locator(`[data-tab="${exec.id}"]`).click();
      await expectPrompt(promptBox(page), "Keep the task draft");
      await promptBox(page).fill("");
      await state.product("tasks.rename", { id: exec.id, name: "Build" });
      await expect(page.locator(`[data-tab="${exec.id}"]`)).toContainText(
        "Build",
      );
      expect(
        (await state.product("tasks.list", { directory: state.directory }))
          .find((t) => t.id === exec.id)!
          .name,
      ).toBe("Build");
      for (
        const ids of [[exec.id, plan.id], [plan.id, exec.id], [
          exec.id,
          plan.id,
        ]]
      ) {
        await state.product("tasks.reorder", {
          directory: state.directory,
          ids,
        });
        await expect(page.locator(".otk-tab-open").first()).toHaveAttribute(
          "data-tab",
          ids[0],
        );
      }
      expect(
        (await state.product("tasks.list", { directory: state.directory }))
          .sort((a, b) => a.order - b.order).map((t) => t.id),
      ).toEqual([exec.id, plan.id]);
      await openSession(state, page, "tstv1-otk");
      await activity(state, "tstv1-helper", "release");
      await activity(state, "tstv1-nested", "release");
      // D76: acknowledging a finish retires attention, not an explicit open.
      const helper = "tstv1-helper", nested = "tstv1-nested";
      const helpers = page.locator(
        `[data-session=${helper}], [data-session=${nested}]`,
      );
      await expect(helpers.locator(".otk-status-light[data-state=finished]"))
        .toHaveCount(2);
      // D67: the active ancestry is root-only, inside the D104 row of
      // Open sessions plus the current crumb. D101 retains Open helpers there.
      const path = page.locator('[data-crumb][data-crumb-path="true"]');
      await expect.poll(() =>
        path.evaluateAll((items) =>
          items.map((item) => item.getAttribute("data-crumb"))
        )
      ).toEqual(["tstv1-otk"]);
      // D101: both were explicitly opened above, so each is retained once
      // in the task row, independently of the selected ancestry path.
      const retained = page.locator(
        `[data-crumb=${helper}], [data-crumb=${nested}]`,
      );
      await expect(retained).toHaveCount(2);
      const pill = page.getByRole("button", { name: /^Subagents:/ });
      await expect(pill).toHaveAccessibleName("Subagents: 2 finished");
      await pill.click();
      const menu = page.getByRole("menu", { name: "Subagents" });
      const agent = (id: string) => menu.locator(`[data-subagent=${id}]`);
      await expect(agent(helper)).toBeVisible();
      await expect(agent(nested)).toBeVisible();
      const finishes = await state.product("sessions.finishes", {});
      await state.product("sessions.seen", {
        sessionID: helper,
        terminal: finishes[helper],
      });
      await expect(pill).toHaveAccessibleName(
        "Subagents: 1 finished, 1 opened",
      );
      await expect(agent(helper)).toBeVisible();
      await expect(agent(nested)).toBeVisible();
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "release",
        target: "trail-delivery",
        sessionID: nested,
      });
      await expect(helpers.locator(".otk-status-light[data-state=finished]"))
        .toHaveCount(0);
      await expect(pill).toHaveAccessibleName("Subagents: 2 opened");
      await expect(agent(nested)).toBeVisible();
      await expect(retained).toHaveCount(2);
      // D91: neither parent delivery nor Clear closes an explicitly opened helper.
      await expect(page.getByRole("button", { name: "Clear finished" }))
        .toHaveCount(0);
      await expect(menu.locator("[data-subagent]")).toHaveCount(2);
      await page.keyboard.press("Escape");
      await expect(
        page.locator("[data-tab=tstv1-helper], [data-tab=tstv1-nested]"),
      )
        .toHaveCount(0);
      await newSessionInTask(page).click();
      await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
      await promptBox(page).fill("Materialize fourth member");
      await promptBox(page).press("Enter");
      await expect(path).toHaveCount(1);
      await expect(path).toHaveAttribute("aria-current", "page");
      await expect(retained).toHaveCount(2);
      await expect.poll(async () =>
        (await state.product("tasks.list", { directory: state.directory }))
          .find((t) => t.id === exec.id)!.sessions
      ).toHaveLength(4);
      await page.reload();
      await expect(page.locator(".otk-tab-open").first()).toHaveAttribute(
        "data-tab",
        exec.id,
      );
      await state.product("tasks.close", { id: exec.id });
      await expect(page.locator(`[data-tab="${exec.id}"]`)).toHaveCount(0);
      for (const id of ["tstv1-otk", "tstv1-second"]) {
        expect(await state.product("session.get", { sessionID: id }))
          .toBeTruthy();
      }
      expect(
        (await state.product("tasks.list", { directory: state.directory }))
          .some((t) => t.id === plan.id),
      ).toBe(true);
    },
  );
  test("sessions.long-task-chain-fold-reveal-and-reduced-color-light", {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const ids = [
      "tstv1-otk",
      ...Array.from({ length: 9 }, (_, i) => `tstv1-chain-${i}`),
    ];
    const task = await state.product("tasks.create", {
      directory: state.directory,
      name: "Long chain",
      sessions: [ids[0]],
    });
    // D104: "If its child parent is opened - it is expected."
    for (const sessionID of ids.slice(0, -1)) {
      await state.product("sessions.opened", { sessionID, opened: true });
    }
    for (const id of ids.slice(1)) await activity(state, id, "hold");
    await page.setViewportSize({ width: 900, height: 1000 });
    await page.goto(`${state.url}/#/local/tstv1-otk/tstv1-chain-8`);
    const chip = page.getByRole("button", {
      name: /^Subagents:/,
    });
    const trail = page.locator(".otk-trail");
    const current = trail.locator('[data-crumb][aria-current="page"]');
    await expect(chip).toBeVisible();
    // Wrapping keeps every active ancestor navigable with full unclipped titles.
    await expect(trail.locator("a[data-crumb]")).toHaveCount(ids.length);
    await expect.poll(() =>
      trail.locator("a[data-crumb]").evaluateAll((nodes) => {
        const rows = new Set(
          nodes.map((node) => Math.round(node.getBoundingClientRect().top)),
        );
        const clipped = nodes.filter((node) => {
          const title = node.querySelector<HTMLElement>(".otk-crumb-title")!;
          return title.scrollWidth > title.clientWidth + 1;
        });
        return { wrapped: rows.size > 1, clipped: clipped.length };
      })
    ).toEqual({ wrapped: true, clipped: 0 });
    await expect(current).toHaveAttribute("data-crumb", "tstv1-chain-8");
    await expect(current).toBeInViewport({ ratio: 0.99 });
    await current.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(trail.locator("[data-crumb=tstv1-chain-7]")).toBeFocused();
    await chip.click();
    const id = "tstv1-chain-6";
    const choice = page.getByRole("menu", { name: "Subagents" }).locator(
      `[data-subagent="${id}"]`,
    );
    await choice.locator(".otk-subagent-name").click();
    await expect(page).toHaveURL(new RegExp(`${id}$`));
    await expect(current).toHaveAttribute("data-crumb", id);
    await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await state.product("prefs.set", { key: "reducedColors", value: true });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-reduced-colors",
      "",
    );
    await chip.click();
    await expect(choice.locator(".otk-lamp-shape"))
      .toHaveCSS("display", "block");
  });
});

test.describe("Discovered ownership", () => {
  test.use({ profile: "contract-sessions-phantom" });
  test(
    "sessions.axiom-three-mandatory-phantoms-inactive-rail-collapsed-reload",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      await state.product("projects.visit", {
        directory: state.directory,
        active: true,
      });
      await state.product("projects.inactive", {
        directory: state.directory,
        inactive: true,
      });
      await activity(state, "tstv1-otk", "hold");
      await activity(state, "tstv1-blocked", "freeze");
      await activity(state, "tstv1-finished", "hold");
      await activity(state, "tstv1-finished", "release");
      await openSession(state, page, "tstv1-otk");
      await page.getByRole("button", { name: "Collapse projects", exact: true })
        .click();
      await page.locator(".otk-panel-collapse").click();
      for (let reload = 0; reload < 2; reload++) {
        if (reload) await page.reload();
        await collapsed(page);
        await visibleOnScreen(
          page.locator(
            '[data-tab="discovered"] .otk-status-light[data-state=blocked]',
          ),
        );
        const light = page.locator(
          `[data-project=${
            JSON.stringify(state.directory)
          }] .otk-status-light[data-state=blocked]`,
        );
        await visibleOnScreen(light);
        expect(
          (await light.boundingBox())!.x + (await light.boundingBox())!.width,
        ).toBeLessThanOrEqual(48);
      }
      expect(
        (await state.product("inbox.get", {})).inbox.projects.find((p) =>
          p.directory === state.directory
        )!.inactive,
      ).toBe(false);
    },
  );
  test(
    "sessions.phantom-preview-pin-double-send-membership-and-idle-seen-departure",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      await activity(state, "tstv1-otk", "hold");
      await openSession(state, page, "tstv1-preview-a");
      await expect(
        page.locator('[data-tab="discovered"][aria-selected=true]'),
      ).toBeVisible();
      await openSession(state, page, "tstv1-preview-b");
      await expect(page.locator("[data-tab=tstv1-preview-a]")).toHaveCount(0);
      await visibleOnScreen(page.locator('[data-tab="discovered"]'));
      await expect(page.locator('[data-tab="discovered"]')).toHaveCSS(
        "font-style",
        "normal",
      );
      await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.locator('[data-tab="discovered"] .otk-status-light'))
        .toHaveAttribute("data-state", "working");
      await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(0);
      await openSession(state, page, "tstv1-double");
      await page.locator('[data-tab="discovered"]').dblclick();
      await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(0);
      await openSession(state, page, "tstv1-send");
      await prompt(page, "Send without a task");
      await expectPrompt(promptBox(page), "");
      await expect(page.locator(".otk-tab[data-kind=task]")).toHaveCount(0);
      await openSession(state, page, "tstv1-pin");
      const task = await state.product("tasks.create", {
        directory: state.directory,
        name: "Send",
        sessions: ["tstv1-send"],
      });
      await state.product("tasks.addSession", {
        id: task.id,
        sessionID: "tstv1-pin",
      });
      await expect(page.locator("[data-tab=tstv1-pin]")).toHaveCount(0);
      expect(
        (await state.product("tasks.list", { directory: state.directory }))
          .find((t) => t.id === task.id)!
          .sessions,
      ).toContain("tstv1-pin");
      await openSession(state, page, "tstv1-otk");
      await activity(state, "tstv1-otk", "release");
      await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await state.product("sessions.seen", {
        sessionID: "tstv1-otk",
        terminal: (await state.product("sessions.finishes", {}))["tstv1-otk"] ??
          0,
      });
      await page.locator(`[data-tab="${task.id}"]`).click();
      // D92: quiet sessions remain in Discovered independent of viewing.
      await visibleOnScreen(page.locator('[data-tab="discovered"]'));
      await openSession(state, page, "tstv1-otk");
      await sessionContext(page, "[data-crumb=tstv1-otk]", "session.close");
      await expect(page.locator('[data-tab="discovered"]')).toBeVisible();
      expect(await state.product("session.get", { sessionID: "tstv1-otk" }))
        .toBeTruthy();
    },
  );
});
