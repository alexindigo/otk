// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import { cssLength } from "../../pages/css-length.ts";
import { subagents } from "../../pages/crumbs.ts";
import { viewByUrl } from "../../pages/sessions.ts";

async function expectPlainTrail(row: Locator) {
  const result = await row.evaluate((row) => {
    const probe = document.createElement("span");
    probe.style.boxShadow = "inset 0 0 0 1.5px var(--otk-accent)";
    row.append(probe);
    const accentOutline = getComputedStyle(probe).boxShadow;
    probe.remove();
    const current = Array.from(
      row.querySelectorAll('.otk-session-crumb[aria-current="page"]'),
    );
    // Inspect the breadcrumb's own boxes, not the shared scroll thumb,
    // status light artwork or the context meter.
    const painted = [
      row,
      ...Array.from(
        row.querySelectorAll(
          ".otk-task-crumbs, .otk-trail, .otk-trail-link, .otk-session-crumb, " +
            ".otk-trail-title, .otk-trail-title *, .otk-trail-separator, " +
            ".otk-trail-separator *",
        ),
      ),
    ].flatMap((element) =>
      [null, "::before", "::after"].flatMap((pseudo) => {
        const css = getComputedStyle(element, pseudo);
        const border = [
          css.borderTopWidth,
          css.borderRightWidth,
          css.borderBottomWidth,
          css.borderLeftWidth,
        ];
        const expectedShadow = pseudo === null &&
            (element.matches(
              '.otk-session-crumb.is-current[aria-current="page"]',
            ) ||
              (!!element.closest(
                ".otk-overflow-measure, .otk-overflow-compact-measure",
              ) &&
                element.matches(".otk-session-crumb.is-current")))
          ? accentOutline
          : "none";
        const decoration = css.textDecorationLine !== "none" ||
          border.some((width) => width !== "0px") ||
          css.backgroundColor !== "rgba(0, 0, 0, 0)" ||
          css.backgroundImage !== "none" ||
          css.boxShadow !== expectedShadow ||
          !!pseudo && !["none", "normal"].includes(css.content);
        return decoration
          ? [{
            element: element.getAttribute("class") ?? element.localName,
            pseudo,
            underline: css.textDecorationLine,
            border,
            background: css.backgroundColor,
            shadow: css.boxShadow,
            expectedShadow,
            content: css.content,
          }]
          : [];
      })
    );
    return { accentOutline, currentCount: current.length, painted };
  });
  expect(result.accentOutline).not.toBe("none");
  expect(result.currentCount).toBeGreaterThanOrEqual(1);
  expect(
    result.painted,
    "no fill, underline, border or bar; only the current crumb has the 1.5px inset accent shadow",
  ).toEqual([]);
}

async function expectLinkMark(crumb: Locator) {
  await expect(crumb.locator(".otk-trail-title")).toHaveCSS(
    "text-decoration-line",
    "underline",
  );
  await expect(crumb).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const expectedShadow = await crumb.evaluate((el) => {
    if (el.getAttribute("aria-current") !== "page") return "none";
    const probe = document.createElement("span");
    probe.style.boxShadow = "inset 0 0 0 1.5px var(--otk-accent)";
    el.append(probe);
    const shadow = getComputedStyle(probe).boxShadow;
    probe.remove();
    return shadow;
  });
  await expect(crumb).toHaveCSS("box-shadow", expectedShadow);
  const inline = await cssLength(crumb, "--space-2");
  const block = await cssLength(crumb, "--space-1");
  const gaps = await crumb.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const lamp = el.querySelector(".otk-status-light")!.getBoundingClientRect();
    const title = el.querySelector(".otk-trail-title")!.getBoundingClientRect();
    return {
      left: lamp.left - box.left,
      right: box.right - title.right,
      top: Math.min(lamp.top, title.top) - box.top,
      bottom: box.bottom - Math.max(lamp.bottom, title.bottom),
    };
  });
  expect(Math.min(gaps.left, gaps.right)).toBeGreaterThanOrEqual(inline - .5);
  expect(Math.abs(gaps.left - gaps.right)).toBeLessThanOrEqual(1);
  expect(Math.min(gaps.top, gaps.bottom)).toBeGreaterThanOrEqual(block - .5);
  expect(Math.abs(gaps.top - gaps.bottom)).toBeLessThanOrEqual(1);
}

test.use({ profile: "contract-sessions-tab-groups" });
for (
  const [name, theme] of [["dark", "otk-dark"], ["linen", "otk-light"], [
    "stone",
    "otk-light-stone",
  ]]
) {
  test(
    `decisions.D67-D66-D3-ancestry-only-and-one-composer-subagent-inventory-${name}`,
    {
      tag: ["@sessions", "@attention", "@load", "@visual", "@contracts"],
    },
    async ({ isolatedState: state, page }, info) => {
      const root = "tstv1-otk",
        child = "tstv1-group-a",
        deep = "tstv1-trail-nested";
      // Keep the compact-width probe on a task trail. The Discovered trail has
      // an additional page crumb and exercises its paged layout separately.
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Breadcrumb verification",
        sessions: [root],
      });
      await state.product("sessions.opened", { sessionID: root, opened: true });
      const taskRow = page.locator(".otk-task-crumbs"),
        trail = taskRow.locator(".otk-trail");
      const breadcrumbRow = page.locator(".otk-breadcrumb-row");
      const crumb = (id: string) => trail.locator(`[data-crumb="${id}"]`);
      const crumbIDs = (scope: Locator) =>
        scope.locator("[data-crumb]").evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-crumb"))
        );
      // One crumb row: distinguish D67's active path from all retained Opens.
      const ids = () =>
        trail.locator('[data-crumb-path="true"]').evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-crumb"))
        );
      const openedIDs = [
        child,
        "tstv1-trail-blocked",
        "tstv1-trail-cont-1",
        deep,
      ];
      const familyOrder = [
        root,
        child,
        deep,
        "tstv1-trail-blocked",
        "tstv1-trail-cont-1",
      ];
      const frames = await wire(page);
      const wireCursor = () => ({
        sent: frames.sent.length,
        received: frames.received.length,
      });
      const expectOpenSaved = (
        id: string,
        since: ReturnType<typeof wireCursor>,
      ) =>
        expect.poll(() =>
          frames.sent.slice(since.sent).some(({ frame }) =>
            frame.method === "sessions.opened" &&
            frame.params?.sessionID === id &&
            frame.params.opened === true &&
            frames.received.slice(since.received).some((reply) =>
              reply.t === "request.result" && reply.ref?.key === frame.ref?.key
            )
          )
        ).toBe(true);
      const shot = (name: string, theme: string) =>
        page.screenshot({
          path: process.env.OTK_TRAIL_SCREENSHOTS
            ? `${process.env.OTK_TRAIL_SCREENSHOTS}/trail-${name}-${theme}.png`
            : info.outputPath(`trail-${name}-${theme}.png`),
          fullPage: true,
          animations: "disabled",
        });
      // Each independent theme starts with a fresh finished run to observe.
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "hold",
        target: "trail-decisions",
      });
      await state.product("prefs.set", { key: "theme", value: theme });
      await viewByUrl(state, page, root);
      await page.setViewportSize({ width: 1920, height: 1000 });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await expect.poll(ids).toEqual([root]);
      await expect.poll(() => crumbIDs(taskRow)).toEqual(familyOrder);
      await expect(trail.locator(`[data-crumb="${root}"]`)).toHaveText(
        "comm#ark | main",
      );
      await expect(taskRow.locator(".otk-folded-crumbs,.otk-trail-menu"))
        .toHaveCount(0);
      await page.mouse.move(0, 999);
      await expectPlainTrail(breadcrumbRow);
      await shot("main-normal", name);
      await crumb(root).hover();
      await expectLinkMark(crumb(root));
      await shot("main-hover", name);
      await page.mouse.move(0, 999);
      await page.setViewportSize({ width: 900, height: 1000 });
      await expect.poll(ids).toEqual([root]);
      await shot("main-narrow", name);
      const control = subagents(page);
      await expect(control).toHaveAccessibleName(
        "Subagents: 1 needs you, 1 finished, 2 running", // D78
      );
      await expect(
        control.locator(".otk-status-light:visible").first(),
      )
        .toHaveAttribute(
          "data-state",
          "blocked",
        );
      await control.click();
      const menu = page.getByRole("menu", { name: "Subagents", exact: true });
      await expect(menu.locator("[data-subagent]")).toHaveCount(4);
      for (const id of openedIDs) {
        await expect(menu.locator(`[data-subagent="${id}"]`)).toBeVisible();
      }
      for (let n = 0; n < 60; n++) {
        if (n !== 1) {
          await expect(menu.locator(`[data-subagent="tstv1-trail-cont-${n}"]`))
            .toHaveCount(0);
        }
      }
      for (const id of ["tstv1-group-b", "tstv1-group-quiet"]) {
        await expect(menu.locator(`[data-subagent="${id}"]`)).toHaveCount(0);
      }
      for (const id of [child, deep]) {
        await expect(menu.locator(`[data-subagent="${id}"] .otk-subagent-time`))
          .toContainText("14m");
      }
      const rowHeight = await cssLength(menu, "--menu-row-height");
      await expect.poll(() =>
        menu.locator("[data-subagent]").evaluateAll(
          (rows, rowHeight) =>
            rows.every((row) => {
              const title = row.querySelector(".otk-subagent-name")!
                  .getBoundingClientRect(),
                time = row.querySelector(".otk-subagent-time")!
                  .getBoundingClientRect();
              return Math.abs(title.height - rowHeight) <= .5 &&
                time.left >= title.right &&
                Math.abs(
                    (time.top + time.bottom - title.top - title.bottom) / 2,
                  ) <=
                  1;
            }),
          rowHeight,
        )
      ).toBe(true);
      await shot("subagents-open", name);
      for (const id of openedIDs) {
        const since = wireCursor();
        await menu.locator(`[data-subagent="${id}"] .otk-subagent-name`)
          .click();
        await expect(page).toHaveURL(new RegExp(`${id}$`));
        await expect.poll(async () => (await ids()).at(-1)).toBe(id);
        await expectOpenSaved(id, since);
        await expect(control).toHaveAccessibleName(
          id === child || id === "tstv1-trail-blocked"
            ? "Subagents: 1 needs you, 1 finished, 2 running"
            : "Subagents: 1 needs you, 2 running, 1 opened",
        );
        await control.click();
        if (id === "tstv1-trail-cont-1") {
          // D76 supersedes D72 for an explicitly opened finish: keep its row,
          // without counting it as unfinished or unseen work.
          const opened = menu.getByRole("group", { name: "Opened 1" });
          await expect(opened.locator(`[data-subagent="${id}"]`)).toBeVisible();
          await expect(menu.locator("[data-subagent]")).toHaveCount(4);
        }
      }
      await page.setViewportSize({ width: 1920, height: 1000 });
      await expect.poll(ids).toEqual([root, child, deep]);
      await expect.poll(() => crumbIDs(taskRow)).toEqual([
        root,
        child,
        deep,
        "tstv1-trail-blocked",
        "tstv1-trail-cont-1",
      ]);
      const since = wireCursor();
      await menu.locator(`[data-subagent="${child}"] .otk-subagent-name`)
        .click();
      await expect(page).toHaveURL(new RegExp(`${child}$`));
      await expectOpenSaved(child, since);
      await expect.poll(ids).toEqual([root, child]);
      await expect.poll(() => crumbIDs(taskRow)).toEqual(familyOrder);
      await crumb(root).click();
      await expect(page).toHaveURL(new RegExp(`${root}$`));
      await expect.poll(ids).toEqual([root]);
      await expect.poll(() => crumbIDs(taskRow)).toEqual(familyOrder);
      // D103: a direct view doesn't open the session or its ancestors.
      // `tstv1-trail-cont-1` was already seen above, so closing it removes it.
      const stillActive = [root, child, deep, "tstv1-trail-blocked"];
      for (const sessionID of openedIDs) {
        await state.product("sessions.opened", { sessionID, opened: false });
      }
      await page.reload();
      await expect.poll(() => crumbIDs(taskRow)).toEqual(stillActive);
      await viewByUrl(state, page, deep);
      await page.setViewportSize({ width: 1920, height: 1000 });
      await expect.poll(ids).toEqual([root, child, deep]);
      await expect(crumb(deep)).toHaveAttribute("aria-current", "page");
      await viewByUrl(state, page, root);
      await expect.poll(() => crumbIDs(taskRow)).toEqual(stillActive);
      await viewByUrl(state, page, deep);
      await expect(crumb(deep)).toHaveAttribute("aria-current", "page");
      const beforeOpen = wireCursor();
      await crumb(deep).click();
      await expectOpenSaved(deep, beforeOpen);
      await viewByUrl(state, page, root);
      await expect.poll(() => crumbIDs(taskRow)).toEqual(stillActive);
      await viewByUrl(state, page, deep);
      await state.product("sessions.opened", {
        sessionID: child,
        opened: true,
      });
      await expect.poll(ids).toEqual([root, child, deep]);
      await expect.poll(() =>
        trail.locator("[data-crumb]").evaluateAll((nodes) =>
          new Set(nodes.map((n) => Math.round(n.getBoundingClientRect().top)))
            .size
        )
      ).toBe(1);
      await page.mouse.move(0, 999);
      await expectPlainTrail(breadcrumbRow);
      for (const id of [root, child, deep]) {
        await expect(crumb(id)).toHaveJSProperty("tagName", "A");
        await expect(crumb(id)).toHaveAttribute("href", new RegExp(`${id}$`));
        const lamp = crumb(id).locator(":scope > .otk-status-light");
        await expect(crumb(id).locator(".otk-status-light")).toHaveCount(1);
        await expect(lamp).toBeVisible();
        const lampBox = (await lamp.boundingBox())!;
        const titleBox = (await crumb(id).locator(".otk-trail-title")
          .boundingBox())!;
        expect(Math.abs(
          lampBox.y + lampBox.height / 2 -
            (titleBox.y + titleBox.height / 2),
        )).toBeLessThanOrEqual(1);
      }
      await expect(taskRow.locator("[data-crumb][aria-current]")).toHaveCount(
        1,
      );
      await expect(crumb(deep)).toHaveAttribute("aria-current", "page");
      await expect(crumb(deep)).toHaveCSS("font-weight", "500");
      const ancestorColor = await crumb(root).evaluate((el) =>
        getComputedStyle(el).color
      );
      await expect(crumb(deep)).not.toHaveCSS("color", ancestorColor);
      const chevrons = trail.locator(".otk-trail-separator:visible > svg");
      await expect(chevrons).toHaveCount(2);
      for (const chevron of await chevrons.all()) {
        await expect(chevron.locator("path")).toHaveCount(1);
      }
      await shot("deep-normal", name);
      await crumb(root).hover();
      await expectLinkMark(crumb(root));
      await shot("deep-hover", name);
      await page.mouse.move(0, 999);
      await crumb(root).focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(crumb(root)).toBeFocused();
      await expect(crumb(root)).toHaveCSS("outline-width", "2px");
      await expectLinkMark(crumb(root));
      await shot("deep-focus", name);
      await crumb(root).blur();
      await page.setViewportSize({ width: 900, height: 1000 });
      await expect.poll(() =>
        trail.locator("[data-crumb]").evaluateAll((nodes) =>
          new Set(nodes.map((n) => Math.round(n.getBoundingClientRect().top)))
            .size
        )
      ).toBeGreaterThan(1);
      await expect.poll(ids).toEqual([root, child, deep]);
      const currentTitle = crumb(deep).locator(".otk-trail-title");
      await expect(currentTitle).toBeVisible();
      await expect(currentTitle).toHaveText("Nested verification branch tail");
      await expect(currentTitle).toHaveCSS("text-overflow", "ellipsis");
      await expect.poll(() =>
        trail.locator("[data-crumb] .otk-trail-title:visible").evaluateAll((
          nodes,
        ) =>
          nodes.every((node) => {
            const box = node.getBoundingClientRect(),
              control = node.closest("[data-crumb]")!.getBoundingClientRect();
            return box.left >= control.left && box.right <= control.right &&
              node.scrollWidth <= node.clientWidth + 1;
          })
        )
      ).toBe(true);
      await shot("deep-narrow", name);
      const beforeClick = wireCursor();
      await crumb(child).click();
      await expect.poll(ids).toEqual([root, child]);
      // Clicking the ancestry link is an explicit Open of that exact session.
      await expectOpenSaved(child, beforeClick);
      await state.product("sessions.opened", {
        sessionID: child,
        opened: false,
      });
      await viewByUrl(state, page, deep);
      await page.reload();
      await expect.poll(ids).toEqual([root, child, deep]);
      await state.product("sessions.opened", {
        sessionID: deep,
        opened: false,
      });
      // D103: the selected delivered helper is current but isn't opened or in D66.
      await viewByUrl(state, page, "tstv1-trail-cont-0");
      await expect.poll(ids).toEqual([root, "tstv1-trail-cont-0"]);
      await subagents(page).click();
      await expect(page.locator('[data-subagent="tstv1-trail-cont-0"]'))
        .toHaveCount(0);
    },
  );
}
