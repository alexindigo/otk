// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import { crumbRow, taskCrumb } from "../../pages/crumbs.ts";
import { rightClick } from "../../pages/menus.ts";
import {
  activity,
  contextMenu,
  sessionContext,
  viewByUrl,
} from "../../pages/sessions.ts";

const tags = { tag: ["@sessions", "@contracts", "@isolated"] };
const SIZES = [
  { width: 2000, height: 1196 },
  { width: 1440, height: 1000 },
] as const;

const prompt = (state: TestState, sessionID: string, text: string) =>
  state.product("session.prompt", {
    sessionID,
    mode: "normal",
    parts: [{ kind: "text", text }],
  });

async function saveReviewShot(page: Page, name: string) {
  const dir = process.env.OTK_FAMILIES_SHOTS;
  if (!dir) return;
  await page.mouse.move(0, 0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((done) =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))
    );
  });
  await page.screenshot({
    path: `${dir}/${name}.png`,
    fullPage: true,
    animations: "disabled",
    caret: "hide",
  });
}

async function accentShadow(locator: Locator): Promise<string> {
  return await locator.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.boxShadow = "inset 0 0 0 1.5px var(--otk-accent)";
    el.append(probe);
    const shadow = getComputedStyle(probe).boxShadow;
    probe.remove();
    return shadow;
  });
}

async function crumbRects(
  page: Page,
  ids: readonly string[],
): Promise<
  Record<string, { x: number; y: number; width: number; height: number }>
> {
  const entries = await Promise.all(
    ids.map(async (id) => {
      const box = (await taskCrumb(page, id).boundingBox())!;
      return [id, box] as const;
    }),
  );
  return Object.fromEntries(entries);
}

test.describe("session families lifecycle", () => {
  test.use({ profile: "contract-sessions-hierarchy" });

  for (const size of SIZES) {
    test(
      `sessions.unopened-helper-lifecycle-and-menu-${size.width}x${size.height}`,
      tags,
      async ({ isolatedState: state, page }) => {
        const root = "tstv1-otk";
        const helper = "tstv1-helper";
        await state.product("prefs.set", { key: "theme", value: "otk-dark" });
        await state.product("prefs.set", { key: "notify.toast", value: false });
        await state.product("tasks.create", {
          directory: state.directory,
          name: "Marketing",
          sessions: [root],
        });
        await state.product("sessions.opened", {
          sessionID: root,
          opened: true,
        });
        await state.product("layout.patch", {
          leftCollapsed: false,
          rightCollapsed: true,
        });
        await page.setViewportSize(size);
        await viewByUrl(state, page, root);

        const helperCrumb = taskCrumb(page, helper);
        await expect(taskCrumb(page, root)).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect(helperCrumb).toHaveCount(0);

        // Working unopened helper appears beside its parent with a working lamp.
        await activity(state, helper, "hold");
        await expect(helperCrumb).toBeVisible();
        await expect(helperCrumb.locator(".otk-status-light")).toHaveAttribute(
          "data-state",
          "working",
        );

        // Automatic unopened helper's context menu omits "Close session".
        await rightClick(page, `[data-crumb="${helper}"]`);
        const menu = page.locator(contextMenu);
        await expect(menu).toBeVisible();
        await expect(
          menu.locator('[data-context-command="session.open-target"]'),
        ).toBeVisible();
        await expect(
          menu.locator('[data-context-command="session.close"]'),
        ).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);

        // Blocks and stays beside its parent.
        await activity(state, helper, "freeze");
        await expect(helperCrumb).toBeVisible();
        await expect(helperCrumb.locator(".otk-status-light")).toHaveAttribute(
          "data-state",
          "blocked",
        );
        await helperCrumb.blur();
        await saveReviewShot(page, `one-blocked-${size.width}x${size.height}`);

        // Finishes without delivery and stays.
        await activity(state, helper, "release");
        await expect(helperCrumb).toBeVisible();
        await expect(helperCrumb.locator(".otk-status-light")).toHaveAttribute(
          "data-state",
          "finished",
        );

        // Result is taken -> unopened helper leaves.
        await state.controller.call("scenario", {
          lease: state.lease.lease,
          action: "release",
          target: "trail-delivery",
          sessionID: helper,
        });
        await expect(helperCrumb).toHaveCount(0);

        // Explicitly opened helper stays after delivery until closed.
        await activity(state, helper, "hold");
        await expect(helperCrumb).toBeVisible();
        await helperCrumb.click();
        await expect(helperCrumb).toHaveAttribute("aria-current", "page");
        await taskCrumb(page, root).click();
        await expect(taskCrumb(page, root)).toHaveAttribute(
          "aria-current",
          "page",
        );
        await activity(state, helper, "release");
        await state.controller.call("scenario", {
          lease: state.lease.lease,
          action: "release",
          target: "trail-delivery",
          sessionID: helper,
        });
        await expect(helperCrumb).toBeVisible();
        await expect(helperCrumb.locator(".otk-status-light")).toHaveAttribute(
          "data-state",
          "none",
        );

        // Now that it is opened, Close session is offered and removes it.
        await sessionContext(
          page,
          `[data-crumb="${helper}"]`,
          "session.close",
        );
        await expect(helperCrumb).toHaveCount(0);
      },
    );
  }
});

test.describe("session families surface, stability, wrap and narrow layout", () => {
  for (const size of SIZES) {
    test(
      `sessions.family-surface-stability-reload-and-draft-${size.width}x${size.height}`,
      tags,
      async ({ isolatedState: state, page }) => {
        await state.product("prefs.set", { key: "theme", value: "otk-dark" });
        await state.product("prefs.set", { key: "notify.toast", value: false });
        const readme = await seed(state, "README refresh for release");
        const copy = await seed(state, "Copy review", readme.nativeID);
        const examples = await seed(state, "Check examples", readme.nativeID);
        const notes = await seed(state, "Release notes review");
        const otherTaskRoot = await seed(state, "Backlog triage");

        const marketing = await state.product("tasks.create", {
          directory: state.directory,
          name: "marketing",
          sessions: [readme.id, notes.id],
        });
        const backlog = await state.product("tasks.create", {
          directory: state.directory,
          name: "backlog",
          sessions: [otherTaskRoot.id],
        });
        await state.product("sessions.opened", {
          sessionID: readme.id,
          opened: true,
        });
        await state.product("sessions.opened", {
          sessionID: notes.id,
          opened: true,
        });
        await state.product("sessions.opened", {
          sessionID: otherTaskRoot.id,
          opened: true,
        });

        await page.setViewportSize(size);
        await openSession(state, page, readme.id, {
          leftCollapsed: false,
          rightCollapsed: true,
        });

        const holdCopy = await state.queue(["Copy review done."], "held");
        const holdExamples = await state.queue(["Examples checked."], "held");
        try {
          await prompt(state, copy.id, "Review the README copy.");
          await prompt(state, examples.id, "Verify the README examples.");

          const nav = crumbRow(page).getByRole("navigation", {
            name: "Task sessions",
          });
          await expect(taskCrumb(page, copy.id)).toBeVisible();
          await expect(taskCrumb(page, examples.id)).toBeVisible();
          await expect(taskCrumb(page, notes.id)).toBeVisible();

          // Exact order: readme > copy | examples, then separate root notes.
          await expect.poll(() =>
            nav.locator("[data-crumb]").evaluateAll((nodes) =>
              nodes.map((n) => n.getAttribute("data-crumb"))
            )
          ).toEqual([readme.id, copy.id, examples.id, notes.id]);

          // One chevron and one vertical peer divider inside one shared surface.
          await expect(nav.locator(".otk-trail-separator:visible")).toHaveCount(
            1,
          );
          await expect(nav.locator(".otk-trail-peer-divider:visible"))
            .toHaveCount(1);

          const readmeGroup = nav.locator(
            `[data-overflow-group="${readme.id}"]`,
          );
          const notesGroup = nav.locator(`[data-overflow-group="${notes.id}"]`);
          await expect(readmeGroup.locator("[data-crumb]")).toHaveCount(3);
          await expect(notesGroup.locator("[data-crumb]")).toHaveCount(1);

          // Shared family wrapper has raised surface; lone root wrapper is transparent.
          const surfaceBg = await readmeGroup.evaluate((el) => {
            const probe = document.createElement("span");
            probe.style.background = "var(--otk-surface)";
            el.append(probe);
            const expected = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return {
              actual: getComputedStyle(el).backgroundColor,
              expected,
              shadow: getComputedStyle(el).boxShadow,
            };
          });
          expect(surfaceBg.actual).toBe(surfaceBg.expected);
          expect(surfaceBg.actual).not.toBe("rgba(0, 0, 0, 0)");
          expect(surfaceBg.shadow).toBe("none");
          await expect(notesGroup).toHaveCSS(
            "background-color",
            "rgba(0, 0, 0, 0)",
          );

          // Orange outline only on the current crumb, never on the group or other crumbs.
          // Current crumb is weight 500, unselected crumbs are weight 400, and lamp gap is --space-2.
          const outline = await accentShadow(taskCrumb(page, readme.id));
          await expect(taskCrumb(page, readme.id)).toHaveCSS(
            "box-shadow",
            outline,
          );
          await expect(taskCrumb(page, readme.id)).toHaveCSS(
            "font-weight",
            "500",
          );
          await expect(taskCrumb(page, readme.id)).toHaveText(
            "README refresh for release",
          );
          for (const other of [copy.id, examples.id, notes.id]) {
            await expect(taskCrumb(page, other)).toHaveCSS(
              "box-shadow",
              "none",
            );
            await expect(taskCrumb(page, other)).toHaveCSS(
              "font-weight",
              "400",
            );
          }
          const lampGap = await taskCrumb(page, readme.id).evaluate((el) => {
            const probe = document.createElement("span");
            probe.style.width = "var(--space-2)";
            el.append(probe);
            const expected = getComputedStyle(probe).width;
            probe.remove();
            return { actual: getComputedStyle(el).columnGap, expected };
          });
          expect(lampGap.actual).toBe(lampGap.expected);

          // aria-level reflects visible depth (1 for roots, 2 for direct children).
          await expect(
            nav.locator(`[data-task-member="${readme.id}"]`),
          ).toHaveAttribute("aria-level", "1");
          await expect(
            nav.locator(`[data-task-member="${copy.id}"]`),
          ).toHaveAttribute("aria-level", "2");
          await expect(
            nav.locator(`[data-task-member="${examples.id}"]`),
          ).toHaveAttribute("aria-level", "2");
          await expect(
            nav.locator(`[data-task-member="${notes.id}"]`),
          ).toHaveAttribute("aria-level", "1");

          await saveReviewShot(
            page,
            `two-helpers-working-${size.width}x${size.height}`,
          );

          // Type draft text in readme's composer before switching.
          const draftText = "Keep my draft across family switches";
          const editor = page.locator(".otk-prompt-input");
          await editor.click();
          await page.keyboard.type(draftText);
          await expect(editor).toContainText(draftText);

          // Clicking the second helper moves nothing (within 1px).
          const ids = [readme.id, copy.id, examples.id, notes.id] as const;
          const before = await crumbRects(page, ids);
          await taskCrumb(page, examples.id).click();
          await expect(taskCrumb(page, examples.id)).toHaveAttribute(
            "aria-current",
            "page",
          );
          const after = await crumbRects(page, ids);
          for (const id of ids) {
            expect(Math.abs(after[id].x - before[id].x), `${id}.x`)
              .toBeLessThanOrEqual(1);
            expect(Math.abs(after[id].y - before[id].y), `${id}.y`)
              .toBeLessThanOrEqual(1);
            expect(Math.abs(after[id].width - before[id].width), `${id}.w`)
              .toBeLessThanOrEqual(1);
            expect(Math.abs(after[id].height - before[id].height), `${id}.h`)
              .toBeLessThanOrEqual(1);
          }

          // Outline moved to the second helper only, still not on the group.
          await expect(taskCrumb(page, examples.id)).toHaveCSS(
            "box-shadow",
            outline,
          );
          await expect(taskCrumb(page, readme.id)).toHaveCSS(
            "box-shadow",
            "none",
          );
          await expect(readmeGroup).toHaveCSS("box-shadow", "none");

          // Task switch and back keeps every row (opened `examples` sorts ahead
          // of automatic `copy` once the task is entered fresh).
          await page.locator(`[data-tab="${backlog.id}"]`).click();
          await expect(taskCrumb(page, otherTaskRoot.id)).toBeVisible();
          await page.locator(`[data-tab="${marketing.id}"]`).click();
          await expect.poll(() =>
            nav.locator("[data-crumb]").evaluateAll((nodes) =>
              nodes.map((n) => n.getAttribute("data-crumb"))
            )
          ).toEqual([readme.id, examples.id, copy.id, notes.id]);

          // Reload keeps the row and draft text on readme.
          await page.reload();
          await expect.poll(() =>
            nav.locator("[data-crumb]").evaluateAll((nodes) =>
              nodes.map((n) => n.getAttribute("data-crumb"))
            )
          ).toEqual([readme.id, examples.id, copy.id, notes.id]);
          await taskCrumb(page, readme.id).click();
          await expect(taskCrumb(page, readme.id)).toHaveAttribute(
            "aria-current",
            "page",
          );
          await expect(page.locator(".otk-prompt-input")).toContainText(
            draftText,
          );
        } finally {
          await state.native(`/session/${readme.nativeID}`, "DELETE");
          await state.release(holdCopy.gate);
          await state.release(holdExamples.gate);
        }
      },
    );
  }

  test(
    "sessions.many-helpers-wrap-without-clipping-and-narrow-clears-composer",
    tags,
    async ({ isolatedState: state, page }) => {
      await state.product("prefs.set", { key: "theme", value: "otk-dark" });
      await state.product("prefs.set", { key: "notify.toast", value: false });
      const readme = await seed(state, "README refresh for release");
      const helpers = [];
      const titles = [
        "Copy review pass",
        "Check code examples",
        "Verify install steps",
        "Audit changelog notes",
        "Check dark screenshots",
        "Inspect API tables",
        "Review migration guide",
        "Check upgrade warnings",
        "Verify CLI flags",
        "Audit link targets",
        "Check keyboard shortcuts",
        "Review release checklist",
        "Verify theme contrast",
        "Check mobile gutters",
        "Audit error messages",
        "Review offline drafts",
        "Check reconnect flow",
        "Verify panel toggles",
        "Inspect status lamps",
        "Review search filter",
        "Check prompt history",
        "Verify final signoff",
      ];
      for (const title of titles) {
        helpers.push(await seed(state, title, readme.nativeID));
      }
      await state.product("tasks.create", {
        directory: state.directory,
        name: "marketing",
        sessions: [readme.id],
      });
      await state.product("sessions.opened", {
        sessionID: readme.id,
        opened: true,
      });

      const gates = [];
      for (const helper of helpers) {
        gates.push(await state.queue([`Done: ${helper.id}`], "held"));
        await prompt(state, helper.id, `Run ${helper.id}`);
      }
      try {
        await openSession(state, page, readme.id, {
          leftCollapsed: false,
          rightCollapsed: true,
        });
        const nav = crumbRow(page).getByRole("navigation", {
          name: "Task sessions",
        });
        await expect(nav.locator("[data-crumb]")).toHaveCount(
          1 + helpers.length,
        );

        for (const size of SIZES) {
          await page.setViewportSize(size);
          await expect.poll(async () => {
            const metrics = await nav.evaluate((el) => {
              const items = Array.from(
                el.querySelectorAll<HTMLElement>("[data-crumb]"),
              );
              const rows = new Set(
                items.map((node) =>
                  Math.round(node.getBoundingClientRect().top)
                ),
              );
              const clipped = items.filter((node) => {
                const title = node.querySelector<HTMLElement>(
                  ".otk-crumb-title",
                )!;
                return title.scrollWidth > title.clientWidth + 1;
              });
              const plus = document.querySelector<HTMLElement>(
                ".otk-crumb-primary button",
              )!.getBoundingClientRect();
              const first = items[0].getBoundingClientRect();
              return {
                rowCount: rows.size,
                clippedCount: clipped.length,
                firstLineDelta: Math.abs(
                  (plus.top + plus.bottom) / 2 -
                    (first.top + first.bottom) / 2,
                ),
              };
            });
            return metrics;
          }).toEqual({
            rowCount: expect.any(Number),
            clippedCount: 0,
            firstLineDelta: expect.any(Number),
          });

          const check = await nav.evaluate((el) => {
            const items = Array.from(
              el.querySelectorAll<HTMLElement>("[data-crumb]"),
            );
            const rows = new Set(
              items.map((node) => Math.round(node.getBoundingClientRect().top)),
            );
            const plus = document.querySelector<HTMLElement>(
              ".otk-crumb-primary button",
            )!.getBoundingClientRect();
            const first = items[0].getBoundingClientRect();
            return {
              rowCount: rows.size,
              firstLineDelta: Math.abs(
                (plus.top + plus.bottom) / 2 - (first.top + first.bottom) / 2,
              ),
            };
          });
          expect(check.rowCount).toBeGreaterThanOrEqual(2);
          expect(check.firstLineDelta).toBeLessThanOrEqual(1.5);
          await saveReviewShot(
            page,
            `many-helpers-wrapped-${size.width}x${size.height}`,
          );
        }

        // Narrow 600x800: wrapped row caps at <= 40% viewport height and never overlaps composer.
        await page.setViewportSize({ width: 600, height: 800 });
        await state.product("layout.patch", {
          leftCollapsed: true,
          rightCollapsed: true,
        });
        // Select the last helper so it scrolls into view inside the 40dvh scroll region.
        const lastHelper = helpers.at(-1)!;
        await taskCrumb(page, lastHelper.id).click();
        await expect(taskCrumb(page, lastHelper.id)).toHaveAttribute(
          "aria-current",
          "page",
        );

        const crumbPosition = (currentID: string) =>
          page.evaluate((id) => {
            const header = document.querySelector(".otk-breadcrumb-row")!
              .getBoundingClientRect();
            const overflow = document.querySelector(
              ".otk-task-crumbs .otk-overflow-row",
            )!.getBoundingClientRect();
            const lane = document.querySelector(
              ".otk-task-crumbs .otk-overflow-items",
            )!.getBoundingClientRect();
            const composer = document.querySelector(".otk-prompt")!
              .getBoundingClientRect();
            const current = document.querySelector(
              `[data-crumb="${id}"]`,
            )!.getBoundingClientRect();
            return {
              headerBottom: header.bottom,
              composerTop: composer.top,
              overflowHeight: overflow.height,
              inView: current.top >= lane.top - 1 &&
                current.bottom <= lane.bottom + 1,
              belowLane: current.bottom > lane.bottom + 1,
            };
          }, currentID);

        const narrow = await crumbPosition(lastHelper.id);
        expect(narrow.headerBottom).toBeLessThanOrEqual(narrow.composerTop + 1);
        expect(narrow.overflowHeight).toBeLessThanOrEqual(800 * 0.4 + 2);
        expect(narrow.inView).toBe(true);
        await saveReviewShot(page, "narrow-600x800");

        // Prove the app's own reveal scrolls the row, not Playwright's click:
        // return to the first session so the last helper sits below the 40dvh
        // scrollport, then navigate to the last helper by URL route.
        await taskCrumb(page, readme.id).click();
        await expect(taskCrumb(page, readme.id)).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect.poll(async () =>
          (await crumbPosition(lastHelper.id)).belowLane
        )
          .toBe(true);

        await viewByUrl(state, page, lastHelper.id);
        await expect(taskCrumb(page, lastHelper.id)).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect.poll(async () =>
          (await crumbPosition(lastHelper.id)).inView
        )
          .toBe(true);
      } finally {
        await state.native(`/session/${readme.nativeID}`, "DELETE");
        for (const held of gates) await state.release(held.gate);
      }
    },
  );
});
