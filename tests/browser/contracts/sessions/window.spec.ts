// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { activity, sessionContext } from "../../pages/sessions.ts";
import type { Page } from "@playwright/test";

const viewport = ".otk-project-session-tree";
async function scroll(page: Page, top: number | "end") {
  const pane = page.locator(viewport);
  // Aim at the list surface above its row controls, between the resize
  // handle on the leading edge and the scrollbar on the trailing edge.
  const x = await pane.evaluate((el) => el.clientWidth / 2);
  await pane.hover({ position: { x, y: 2 } });
  // Acquiring another page can extend the physical end. Keep requesting the
  // original target through real wheel input instead of assuming full catalog
  // geometry was present before the first gesture. Each gesture at the end
  // demands one more page; the list never follows it on its own.
  await expect.poll(async () => {
    const delta = await pane.evaluate(
      (e, top) =>
        (top === "end" ? e.scrollHeight - e.clientHeight : top) - e.scrollTop,
      top,
    );
    if (Math.abs(delta) >= 1) await page.mouse.wheel(0, delta);
    return pane.evaluate(
      (e, top) =>
        e.closest(".otk-project-sessions")?.querySelector(
            ".otk-session-loading-row",
          )
          ? Infinity
          : Math.abs(
            e.scrollTop -
              (top === "end" ? e.scrollHeight - e.clientHeight : top),
          ),
      top,
    );
  }, { intervals: [0, 16, 32] }).toBeLessThan(1);
}
const anchor = (page: Page) =>
  page.locator(viewport).evaluate((v) => {
    const r = v.getBoundingClientRect();
    const row = Array.from(
      v.querySelectorAll<HTMLElement>("[data-virtual-key]"),
    ).find((e) => e.getBoundingClientRect().bottom > r.top + .5)!;
    return {
      key: row.dataset.virtualKey!,
      offset: row.getBoundingClientRect().top - r.top,
      top: v.scrollTop,
    };
  });
test.describe("direct route", () => {
  test.use({ profile: "contract-sessions-direct" });
  test(
    "sessions.direct-route-task-metadata-before-hierarchy-held-transcript-independent-paint",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      await state.product("layout.patch", {
        rightCollapsed: false,
        rightView: "sessions",
      });
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Initial grouped work",
        sessions: ["tstv1-core"],
      });
      const frames = await wire(page);
      frames.hold((f) => ["inbox.snapshot", "inbox.patch"].includes(f.t));
      await page.goto(`${state.url}/#/local/tstv1-core`);
      await expect.poll(async () =>
        (await state.observe<{ reads: number }>()).reads
      ).toBeGreaterThan(0);
      await expect.poll(() => frames.held.length).toBeGreaterThan(0);
      await expect(page.locator(".otk-session-row")).toHaveCount(0);
      frames.release();
      const row = page.locator(
        '.otk-session-row[data-session="tstv1-core"][aria-current="page"]',
      );
      await expect(row).toBeVisible({ timeout: 2000 });
      await expect.poll(() =>
        row.evaluate((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.top >= 0 &&
            r.bottom <= innerHeight;
        }), { timeout: 2000 }).toBe(true);
      await expect(page.locator(".otk-session-row")).toHaveCount(1);
      await expect(
        page.locator(
          ".otk-session-group[data-session-group] .otk-control-label",
        ).first(),
      ).toHaveText("Initial grouped work");
      await expect(page.locator("body")).not.toContainText("Core transcript");
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "release",
      });
      await expect(page.locator(".otk-messages")).toContainText(
        "Core transcript",
      );
    },
  );
});
test.describe("measured Sessions", () => {
  test.use({ profile: "contract-sessions-window" });
  test("sessions.retained-editor-reconciliation-blur-is-not-submission", {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "succeed",
    });
    const task = await state.product("tasks.create", {
      directory: state.directory,
      name: "Edited session task",
      sessions: ["tstv1-otk"],
    });
    const other = await state.product("tasks.create", {
      directory: state.directory,
      name: "Other sessions task",
      sessions: ["tstv1-w-0", "tstv1-w-1", "tstv1-w-2"],
    });
    const firstGroup = page.locator(`${viewport} [data-session-group]`).first();
    const frames = await wire(page);
    await openSession(state, page, "tstv1-otk");
    await expect(firstGroup).toHaveAttribute("data-session-group", task.id);
    await sessionContext(page, "[data-session=tstv1-otk]", "session.rename");
    const editor = page.getByRole("textbox", {
      name: "Rename session",
      exact: true,
    });
    await expect(editor).toBeFocused();
    await editor.fill("Retained reconciliation draft");
    const before = frames.sent.length;
    const original = await editor.elementHandle();
    await editor.evaluate((input) => {
      // Witness the native blur, not just a position change in adjacent rows.
      input.addEventListener("blur", () => {
        input.setAttribute("data-reconciliation-blur", "true");
      }, { once: true });
    });
    // A real task-order update moves the keyed Sessions rows. An external
    // DOM splice bypasses the renderer's focus custody (a5a8351e).
    await state.product("tasks.reorder", {
      directory: state.directory,
      ids: [other.id, task.id],
    });
    await expect(firstGroup).toHaveAttribute("data-session-group", other.id);
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue("Retained reconciliation draft");
    expect(
      await editor.evaluate((input, previous) => input === previous, original),
    )
      .toBe(true);
    await expect(editor).toHaveAttribute("data-reconciliation-blur", "true");
    expect(
      frames.sent.slice(before).filter(({ frame }) =>
        frame.method === "session.rename"
      ),
    ).toEqual([]);
    expect(
      (await state.product("session.get", { sessionID: "tstv1-otk" })).title,
    )
      .not.toBe("Retained reconciliation draft");
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await expect(editor).toBeFocused();
      await info.attach(`retained-editor-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    await page.getByRole("searchbox", { name: "Search sessions by title" })
      .click();
    await expect(editor).toHaveCount(0);
    expect(
      (await state.product("session.get", { sessionID: "tstv1-otk" })).title,
    )
      .toBe("Retained reconciliation draft");
  });
  test(
    "sessions.virtual-list-bounded-dom-no-row-body-reads-unmounts-on-collapse",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Selected transcript scope",
        sessions: ["tstv1-otk"],
      });
      const frames = await wire(page);
      await openSession(state, page, "tstv1-otk");
      await expect(page.locator(".otk-session-row").first()).toBeVisible();
      expect(await page.locator(".otk-session-row").count()).toBeLessThan(40);
      expect(frames.sent.filter(({ frame }) =>
        [
          "session.get",
          "session.messages",
          "session.children",
          "models.list",
          "usage.get",
        ].includes(String(frame.method)) &&
        frame.params?.sessionID !== "tstv1-otk"
      )).toEqual([]);
      await page.locator(".otk-panel-collapse").click();
      await expect(page.locator(".otk-right-rail")).toBeVisible();
      await expect(page.locator(".otk-project-sessions")).toHaveCount(0);
    },
  );
  test(
    "sessions.measured-window-identity-focus-menu-search-anchor-editor-and-scope",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }, info) => {
      test.setTimeout(90_000);
      await page.clock.install();
      const task = await state.product("tasks.create", {
        directory: state.directory,
        name: "Windowed execution",
        sessions: ["tstv1-w-10", "tstv1-w-11"],
      });
      const frames = await wire(page);
      await openSession(state, page, "tstv1-otk");
      await scroll(page, "end");
      const last = page.locator("[data-session=tstv1-w-299]");
      await expect(last).toBeVisible();
      expect(
        await last.evaluate((e) => {
          const row = e.closest("[role=listitem]")!;
          return [
            row.getAttribute("aria-posinset"),
            row.getAttribute("aria-setsize"),
          ];
        }),
      ).toEqual(["302", "302"]);
      await expect(last.locator(".otk-session-cost")).toHaveText("$0.13");
      expect(await page.locator(".otk-session-row").count()).toBeLessThan(40);
      await last.locator(".otk-session-open").evaluate((e) => {
        Object.assign(globalThis, { pinnedSessionRow: e });
        (e as HTMLElement).focus();
      });
      await scroll(page, 0);
      await expect.poll(() =>
        page.evaluate(
          "document.activeElement===globalThis.pinnedSessionRow && pinnedSessionRow.isConnected",
        )
      ).toBe(true);
      await expect(page.locator("[data-session=tstv1-w-10]")).toBeVisible();
      const search = page.getByRole("searchbox", {
        name: "Search sessions by title",
      });
      await search.focus();
      await expect(last).toHaveCount(0);
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "fail",
        sessionID: "tstv1-w-299",
      });
      await sessionContext(page, "[data-session=tstv1-w-10]");
      await scroll(page, "end");
      await expect(last.locator(".otk-session-cost")).toHaveText("$2.50");
      await expect(page.locator("[data-session=tstv1-w-10]")).toBeAttached();
      await page.keyboard.press("Escape");
      await search.focus();
      await scroll(page, "end");
      await expect(page.locator("[data-session=tstv1-w-10]")).toHaveCount(0);
      await search.fill("Nested search");
      await expect(page.locator(".otk-session-row")).toHaveCount(2);
      await expect(page.locator("[data-session=tstv1-helper]")).toBeVisible();
      await page.locator("[data-session=tstv1-helper]").click();
      await expect(page).toHaveURL(/tstv1-helper$/);
      await page.locator("[data-panel-view=timeline]").click();
      await expect(page.locator(".otk-project-sessions")).toHaveCount(0);
      await page.locator("[data-panel-view=sessions]").click();
      await expect(search).toHaveValue("Nested search");
      await search.fill("");
      await scroll(page, 3000);
      const before = await anchor(page);
      await state.product("tasks.sessions", {
        id: task.id,
        sessions: ["tstv1-w-11", "tstv1-w-10"],
      });
      await activity(state, "tstv1-w-250", "hold");
      await expect(page.locator("[data-tab=discovered] .otk-status-light"))
        .toHaveAttribute("data-state", "working");
      await expect.poll(async () => {
        const a = await anchor(page);
        return a.key === before.key && Math.abs(a.offset - before.offset) < 1;
      }).toBe(true);
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "fail",
        sessionID: before.key,
        target: "backgrounds",
      });
      await expect(page.locator(`[data-session="${before.key}"]`)).toHaveClass(
        /is-deleted/,
      );
      await expect.poll(async () => {
        const a = await anchor(page);
        return a.key === before.key && Math.abs(a.offset - before.offset) < 1;
      }).toBe(true);
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "fail",
        sessionID: before.key,
      });
      await expect(page.locator(`[data-session="${before.key}"]`)).not
        .toHaveClass(/is-deleted/);
      await page.locator(".otk-panel-collapse").click();
      await expect(page.locator(".otk-project-sessions .otk-virtual-list"))
        .toHaveCount(0);
      await page.locator(".otk-right-rail [data-panel-view=sessions]").click();
      await expect.poll(async () => {
        const a = await anchor(page);
        return a.top > 2900 && a.key === before.key &&
          Math.abs(a.offset - before.offset) < 1;
      }).toBe(true);
      await page.locator(
        '[data-project$="/projects/atmosphera"] .otk-project-open',
      ).click();
      await expect(search).toHaveValue("");
      await expect(page.locator("[data-session=tstv1-w-99]")).toHaveCount(0);
      await search.fill("Approval");
      await page.locator('[data-project$="/projects/otk"] .otk-project-open')
        .click();
      await expect(search).toHaveValue("");
      await expect.poll(() =>
        page.locator(viewport).evaluate((e) => e.scrollTop)
      ).toBeGreaterThan(2900);
      await scroll(page, 1500);
      await expect(page.locator("[data-session=tstv1-w-50]")).toBeAttached();
      await sessionContext(page, "[data-session=tstv1-w-50]", "session.rename");
      const input = page.getByRole("textbox", {
        name: "Rename session",
        exact: true,
      });
      await input.fill("Retained editor");
      await scroll(page, 3000);
      const editing = await anchor(page);
      const renameRow = page.locator(
        '.otk-session-row[data-session="tstv1-w-50"]',
      );
      const original = await renameRow.elementHandle();
      const sameRow = () =>
        renameRow.evaluate((row, first) => row === first, original);
      await input.press("Enter");
      // 2.122: the row renders its confirmed title again after rejection.
      const rejected = renameRow;
      const announcement = page.getByRole("alert", {
        name: /^Renaming session failed/,
      });
      const failure = page.locator('.otk-toast[data-kind="error"]').filter({
        has: announcement,
      });
      await expect(failure).toHaveCount(1);
      await expect(failure).toBeVisible();
      await expect(announcement).toHaveAttribute("aria-atomic", "true");
      await expect(failure).toHaveAttribute("data-note", /operation\//);
      await expect(rejected.getByRole("alert")).toHaveCount(0);
      await expect(input).toHaveCount(0);
      await expect(failure.locator(".otk-toast-title")).toHaveText(
        "Renaming session failed",
      );
      await expect(rejected)
        .toHaveAttribute("data-session", "tstv1-w-50");
      await expect(rejected)
        .toHaveAttribute("title", "Window session 050");
      await expect(
        failure.getByRole("link", { name: "Window session 050", exact: true }),
      ).toHaveAttribute("href", /tstv1-w-50$/);
      await expect(failure).toContainText(
        "The server could not complete the operation (request.params).",
      );
      await expect(failure.getByRole("button", { name: "Retry", exact: true }))
        .toHaveCount(0);
      await expect(rejected.locator(".otk-sidebar-title-text")).toHaveText(
        "Window session 050",
      );
      await expect.poll(() =>
        rejected.evaluate((e) => e.getBoundingClientRect().height)
      ).toBeGreaterThan(30);
      await expect.poll(async () => {
        const a = await anchor(page);
        return a.key === editing.key && Math.abs(a.offset - editing.offset) < 1;
      }).toBe(true);
      expect(
        await page.locator(viewport).evaluate((e) =>
          e.scrollWidth <= e.clientWidth
        ),
      ).toBe(true);
      expect(
        await rejected.evaluate((row) => {
          const selectors = [
            ".otk-sidebar-title-text",
            ".otk-status-light",
            ".otk-sidebar-meta",
          ];
          const ys = selectors.map((s) => {
            const r = row.querySelector(s)!.getBoundingClientRect();
            return r.y + r.height / 2;
          });
          return Math.max(...ys) - Math.min(...ys) <= 1;
        }),
      ).toBe(true);
      // Capture only after the unchanged anchor and geometry proof.
      await rejected.scrollIntoViewIfNeeded();
      for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await expect(input).toHaveCount(0);
        await expect(failure).toBeVisible();
        await expect(failure).toContainText("Renaming session failed");
        await info.attach(`fx17-rename-failure-${theme}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
      }
      const query = "No matching sessions while editing";
      frames.hold((frame, request) =>
        request?.method === "sessions.list" &&
        request.params?.query === query &&
        ["load.chunk", "request.result"].includes(frame.t)
      );
      try {
        await search.fill(query);
        await expect.poll(() => frames.held.length).toBeGreaterThan(0);
        await expect(page.locator(".otk-session-row")).toHaveCount(1);
        expect(await sameRow()).toBe(true);
      } finally {
        frames.release();
      }
      await expect(page.getByText("No matching sessions", { exact: true }))
        .toBeVisible();
      await expect(page.locator(".otk-session-row")).toHaveCount(1);
      expect(await sameRow()).toBe(true);
      await page.clock.fastForward(7000);
      await expect(failure).toBeVisible();
      await failure.getByRole("button", {
        name: "Dismiss notification",
        exact: true,
      }).click();
      await expect(failure).toHaveCount(0);
      await expect(rejected).toHaveCount(1);
      expect(await sameRow()).toBe(true);
      await original.dispose();
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "succeed",
      });
      await sessionContext(page, "[data-session=tstv1-w-50]", "session.rename");
      await expect(input).toHaveValue("Window session 050");
      await input.fill("Retained editor");
      await input.press("Enter");
      await expect(page.locator(".otk-title-editor")).toHaveCount(0);
      await expect(page.locator(".otk-project-sessions")).toContainText(
        "No matching sessions",
      );
      expect(
        (await state.product("session.get", { sessionID: "tstv1-w-50" })).title,
      ).toBe("Retained editor");
      await expect(rejected).toHaveCount(0);
      await search.fill("");
      for (const width of [280, 480]) {
        await state.product("layout.patch", { rightWidth: width });
        await expect.poll(() =>
          page.locator(".otk-right-panel").evaluate((e) =>
            e.getBoundingClientRect().width
          )
        ).toBe(width);
        expect(
          await page.locator(".otk-session-row").evaluateAll((es) =>
            es.every((e) => {
              const a = e.querySelector(".otk-status-light")!
                  .getBoundingClientRect(),
                // Style7 shared ListRow label slot (style7fix note; decision 3).
                b = e.querySelector(".otk-sidebar-title-text")!
                  .getBoundingClientRect();
              return Math.abs(a.y + a.height / 2 - b.y - b.height / 2) <= 1;
            })
          ),
        ).toBe(true);
        expect(
          await page.locator(".otk-session-row .otk-sidebar-title-text")
            .evaluateAll(
              (es) =>
                es.every((e) => getComputedStyle(e).whiteSpace === "nowrap"),
            ),
        ).toBe(true);
        const gaps = await page.locator(".otk-panel-new-session").evaluate(
          (e) => {
            const c = e.getBoundingClientRect(),
              i = e.querySelector("svg")!.getBoundingClientRect();
            return [
              i.top - c.top,
              c.bottom - i.bottom,
              c.right - i.right,
              i.left - c.left,
            ];
          },
        );
        expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
      }
      expect(frames.sent.filter(({ frame }) => frame.method === "usage.get"))
        .toHaveLength(0);
    },
  );
});
