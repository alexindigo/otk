// SPDX-License-Identifier: LGPL-3.0-only
import { hostname } from "node:os";
import type { Page } from "@playwright/test";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";
import { activity } from "../../pages/sessions.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

const localLabel = process.env.OTK_SERVER_NAME?.trim() || hostname();

async function clearLocalCache(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("otk.cache.principal.v1:")) {
        localStorage.removeItem(key);
      }
    }
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase("otk.cache.v1");
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  });
}

test.describe("inbox ownership", () => {
  test.use({ profile: "contract-sessions-inbox" });
  test("sessions.inbox-clock-ageing-view-action-reset-and-inactive-pause", {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await state.product("projects.visit", {
      directory: state.directory,
      active: true,
    });
    await page.addInitScript(
      "(()=>{globalThis.inboxNow=Date.now();Date.now=()=>globalThis.inboxNow;const interval=globalThis.setInterval;globalThis.setInterval=(fn,delay,...args)=>{if(delay===30000)globalThis.inboxTick=fn;return interval(fn,delay,...args)}})()",
    );
    await page.goto(state.url);
    await expect(page.locator(".otk-project-row")).toHaveCount(4);
    const row = page.locator(
      `[data-project=${JSON.stringify(state.directory)}]`,
    );
    const entityKey = `project:${state.directory}`;
    const stateSince = async () =>
      (await state.product("inbox.get", {})).inbox.entities![entityKey]!
        .stateSince!;

    // Trigger a real status change (working -> finished) to anchor the status clock.
    await activity(state, "tstv1-otk", "hold");
    await expect(row).toHaveAttribute("data-rollup", "working");
    await activity(state, "tstv1-otk", "release");
    await expect(row).toHaveAttribute("data-rollup", "finished");
    const finishedSince = await stateSince();

    // S4 (decision 62): ageing never tints the name; only the status clock moves.
    const plain = await row.locator(".otk-sidebar-title-text").evaluate((e) =>
      getComputedStyle(e).color
    );
    for (
      const [hours, text, spoken] of [
        [0, "now", "Finished just now"],
        [2, "2h", "Finished 2 hours ago"],
        [8, "8h", "Finished 8 hours ago"],
        [24, "1d", "Finished 1 day ago"],
      ] as const
    ) {
      await page.evaluate(
        `inboxNow=${finishedSince + hours * 3600000};inboxTick()`,
      );
      await expect(row.locator("time")).toHaveText(text);
      await expect(row.locator("time")).toHaveAccessibleName(spoken);
      await expect(row.locator(".otk-sidebar-title-text")).toHaveCSS(
        "color",
        plain,
      );
    }
    await state.product("prefs.set", { key: "reducedColors", value: true });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-reduced-colors",
      "",
    );
    await expect(row.locator(".otk-sidebar-title-text")).toHaveCSS(
      "text-decoration-line",
      "none",
    );
    await state.product("prefs.set", { key: "reducedColors", value: false });

    // Acknowledging the unseen finish changes status to quiet ("none").
    await openSession(state, page, "tstv1-otk");
    await expect.poll(async () =>
      Object.hasOwn(
        (await state.product("inbox.get", {})).inbox.seen,
        "tstv1-otk",
      )
    ).toBe(true);
    await expect(row).toHaveAttribute("data-rollup", "none");
    const quietSince = await stateSince();
    const quietDatetime = await row.locator("time").getAttribute("datetime");
    await page.evaluate(`inboxNow=${quietSince + 3600000};inboxTick()`);
    await expect(row.locator("time")).toHaveText("1h");
    await expect(row.locator("time")).toHaveAccessibleName(
      "No activity for 1 hour",
    );

    // Visiting an already-quiet project updates lastVisit but changes nothing on the clock.
    const visitBefore =
      (await state.product("inbox.get", {})).inbox.projects.find((p) =>
        p.directory === state.directory
      )!.lastVisit;
    await row.locator(".otk-project-open").click();
    await page.mouse.move(600, 500);
    await row.locator(".otk-project-open").blur();
    await state.product("projects.visit", {
      directory: state.directory,
      active: true,
    });
    const visitAfter =
      (await state.product("inbox.get", {})).inbox.projects.find((p) =>
        p.directory === state.directory
      )!.lastVisit;
    expect(visitAfter).toBeGreaterThanOrEqual(visitBefore);
    await expect(row.locator("time")).toHaveAttribute(
      "datetime",
      quietDatetime!,
    );
    await expect(row.locator("time")).toHaveText("1h");
    await expect(row.locator("time")).toHaveAccessibleName(
      "No activity for 1 hour",
    );

    // A real status change resets the clock to the new status transition.
    await activity(state, "tstv1-otk", "hold");
    await expect(row).toHaveAttribute("data-rollup", "working");
    const workingSince = await stateSince();
    await page.evaluate(`inboxNow=${workingSince};inboxTick()`);
    await expect(row.locator("time")).toHaveText("now");
    await expect(row.locator("time")).toHaveAccessibleName(
      "Working, just started",
    );
    await activity(state, "tstv1-otk", "release");
    await expect(row).not.toHaveAttribute("data-rollup", "working");

    // Marking a project inactive does not pause its status clock: it keeps counting.
    await row.locator(".otk-project-menu > button").click();
    await page.getByRole("menuitem", { name: "Mark inactive", exact: true })
      .click();
    await page.locator(".otk-inactive-toggle").click();
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-rollup", "none");
    const inactiveSince = await stateSince();
    await page.evaluate(`inboxNow=${inactiveSince};inboxTick()`);
    await expect(row.locator("time")).toHaveText("now");
    await page.evaluate(
      `inboxNow=${inactiveSince + 100 * 3600000};inboxTick()`,
    );
    await expect(row.locator("time")).toHaveText("4d 4h");
    await expect(row.locator("time")).toHaveAccessibleName(
      "No activity for 4 days, 4 hours",
    );
  });
  test(
    "sessions.inbox-add-empty-scanned-project-width-reload-and-retained-draft",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const { root, entries } = await state.observe<
        { root: string; entries: { id: string; directory: string }[] }
      >();
      await state.product("projects.templates", {
        templates: [root + "/projects/{project}"],
      });
      await page.goto(state.url);
      await page.getByRole("button", { name: "Add project", exact: true })
        .click();
      await page.getByRole("button", { name: "Advanced", exact: true }).click();
      await expect(page.locator(".otk-template-paths button")).toHaveCount(4);
      await page.locator(".otk-template-paths button").first().click();
      await expect(page.locator("input[name=directory]")).not.toHaveValue("");
      const empty = root + "/empty-project";
      await page.locator("input[name=directory]").fill(empty);
      await page.locator("dialog .otk-form button[type=submit]").click();
      await expect(page).toHaveURL(/#project\//);
      await expect(page).not.toHaveURL(/\/new\//);
      await expect(page.locator(".otk-session-view")).toHaveCount(0);
      await expect(page.locator(".otk-breadcrumb-row")).toHaveCount(0);
      const hero = page.locator('.otk-pane-hero[data-signal="rest"]');
      await expect(hero.getByRole("status")).toHaveText(
        "No tasks yet. Create a task to start a session.",
      );
      const newTask = hero.getByRole("button", {
        name: "New task",
        exact: true,
      });
      await expect(newTask).toBeVisible();
      await expect(page.locator(`[data-project=${JSON.stringify(empty)}]`))
        .toBeVisible();
      expect(
        (await state.product("inbox.get", {})).inbox.projects.find((p) =>
          p.directory === empty
        )?.added,
      ).toBe(true);
      // Add project tracks the directory without eagerly creating a native session or task.
      expect(
        (await state.observe<
          { entries: { id: string; directory: string }[] }
        >()).entries.filter((e) => e.directory === empty),
      ).toHaveLength(0);
      expect(await state.product("tasks.list", { directory: empty }))
        .toEqual([]);
      // Start a task from the landing CTA, then send the first message inside it.
      await newTask.click();
      await page.locator("input[name=taskName]").fill("Bootstrap");
      await page.locator('dialog[open] button[type="submit"]').click();
      await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
      await expect(page.locator(".otk-session-view")).toBeVisible();
      await expect(page.getByRole("tab", { name: "Bootstrap" }))
        .toHaveAttribute("aria-selected", "true");
      await expect(page.locator(".otk-new-session")).toHaveCount(0);
      // Sending the first message in the draft materializes the session and task.
      await prompt(page, "Start work in added project");
      await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
      const created = (await state.observe<
        { entries: { id: string; directory: string }[] }
      >()).entries.find((e) => e.directory === empty)!;
      expect(created).toBeTruthy();
      const [task] = await state.product("tasks.list", { directory: empty });
      expect(task?.sessions).toEqual([created.id]);
      await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const separator = page.locator(".otk-inbox-resizer");
      await separator.click();
      await separator.press("End");
      await expect.poll(() =>
        page.locator(".otk-project-inbox").evaluate((e) =>
          e.getBoundingClientRect().width
        )
      ).toBe(360);
      await separator.press("Home");
      await expect.poll(() =>
        page.locator(".otk-project-inbox").evaluate((e) =>
          e.getBoundingClientRect().width
        )
      ).toBe(160);
      // Width paint is transient until the resize command persists its value.
      await expect.poll(async () =>
        (await state.product("prefs.get", {})).shellLayout.leftWidth
      ).toBe(160);
      await page.reload();
      await expect(page).toHaveURL(new RegExp(`${created.id}$`));
      expect((await state.product("tasks.select", { id: task.id }))?.sessionID)
        .toBe(created.id);
      await expect.poll(() =>
        page.locator(".otk-project-inbox").evaluate((e) =>
          e.getBoundingClientRect().width
        )
      ).toBe(160);
      await page.setViewportSize({ width: 720, height: 800 });
      await expect(page.locator(".otk-project-inbox")).toHaveCSS(
        "position",
        "relative",
      );
      // D74: switch projects with the conversation exposed, not via a sheet.
      // D103: "I need to be able to close them, and open them." Project-name
      // clicks resume only an open session; prepare both draft destinations.
      for (const sessionID of ["tstv1-otk", "tstv1-atmosphera"]) {
        await state.product("sessions.opened", { sessionID, opened: true });
      }
      await state.product("layout.patch", { rightCollapsed: true });
      await expect(page.locator(".otk-right-rail")).toBeVisible();
      const project = page.locator(
        `[data-project=${
          JSON.stringify(entries[0].directory)
        }] .otk-project-open`,
      );
      await project.click();
      await expect(page).toHaveURL(/tstv1-otk$/);
      await promptBox(page).fill("Keep this work");
      const target = page.locator(
        `[data-project=${
          JSON.stringify(entries[1].directory)
        }] .otk-project-open`,
      );
      await target.click();
      await expect(page).toHaveURL(/tstv1-atmosphera$/);
      await project.click();
      await expect(page).toHaveURL(/tstv1-otk$/);
      await expectPrompt(promptBox(page), "Keep this work");
      await target.click();
      await expect(page).toHaveURL(/tstv1-atmosphera$/);
      await expectPrompt(promptBox(page), "");
    },
  );
  test(
    "sessions.reopening-selected-session-resets-visit-without-url-or-draft-replacement",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      await state.product("projects.visit", {
        directory: state.directory,
        active: true,
      });
      await openSession(state, page, "tstv1-otk");
      await expect.poll(async () =>
        Object.hasOwn( // An acknowledgement exists; with no terminal its token is 0.
          (await state.product("inbox.get", {})).inbox.seen,
          "tstv1-otk",
        )
      ).toBe(true);
      const before =
        (await state.product("inbox.get", {})).inbox.projects.find((p) =>
          p.directory === state.directory
        )!.lastVisit;
      await promptBox(page).fill(
        "Keep this draft on the same session",
      );
      const url = page.url();
      await page.locator('[data-session="tstv1-otk"]').click();
      await expect.poll(async () =>
        (await state.product("inbox.get", {})).inbox.projects.find((p) =>
          p.directory === state.directory
        )!.lastVisit
      ).toBeGreaterThan(before);
      await expect(page).toHaveURL(url);
      await expectPrompt(
        promptBox(page),
        "Keep this draft on the same session",
      );
    },
  );
});
test.describe("server merge", () => {
  test.use({ profile: "contract-sessions-merge" });
  test(
    "sessions.merged-servers-duplicate-name-labels-order-status-and-reload",
    { tag: ["@sessions", "@contracts", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const { remoteUrl, remoteEntries } = await state.observe<
        {
          remoteUrl: string;
          remoteEntries: { id: string; directory: string }[];
        }
      >();
      await page.goto(state.url);
      await expect(page.locator(".otk-project-row")).toHaveCount(4);
      await page.locator(".otk-settings-entry").click();
      await page.locator("input[name=url]").fill(remoteUrl);
      await page.locator("input[name=label]").fill("Build machine");
      await page.locator(
        ".otk-settings-content > .otk-form button[type=submit]",
      ).click();
      await expect(page.locator(".otk-project-row")).toHaveCount(8);
      await page.locator(".otk-settings .otk-view-header button").click();
      await expect(page.locator(".otk-settings")).toHaveCount(0);
      await expect(
        page.locator(".otk-server-connection .otk-server-label").first(),
      ).toHaveText(localLabel);
      expect(
        await page.locator(".otk-sidebar-title-qualifier").allTextContents(),
      )
        .toEqual([
          ...Array(4).fill(localLabel),
          ...Array(4).fill("Build machine"),
        ]);
      const order = await page.locator(".otk-project-row").evaluateAll((es) =>
        es.map((e) => (e as HTMLElement).dataset.project)
      );
      await activity(state, "tstv1-luch", "hold");
      await expect(
        page.locator(
          `[data-project=${JSON.stringify(remoteEntries[3].directory)}]`,
        ),
      ).toHaveAttribute("data-rollup", "working");
      expect(
        await page.locator(".otk-project-row").evaluateAll((es) =>
          es.map((e) => (e as HTMLElement).dataset.project)
        ),
      ).toEqual(order);
      // After the reload this server answers last; its rows take their place.
      const local = new URL(state.url).host;
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => answer = resolve);
      await page.routeWebSocket((url) => url.host === local, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => server.send(message));
        server.onMessage((message) => {
          const { t } = parseWsTestFrame<{ t: string }>(message);
          if (/^(index|inbox)\./.test(t)) {
            void answered.then(() => socket.send(message));
          } else socket.send(message);
        });
        let closed = false;
        socket.onClose(() => {
          if (!closed) server.close();
          closed = true;
        });
        server.onClose(() => {
          if (!closed) socket.close();
          closed = true;
        });
      });
      // Clear browser LocalCache to exercise the uncached cold-load server merge order.
      await clearLocalCache(page);
      await page.reload();
      await expect(
        page.locator(".otk-server-connection .otk-server-label").first(),
      ).toHaveText(localLabel);
      await expect.poll(() =>
        page.locator(".otk-project-row").evaluateAll((es) =>
          es.map((e) => (e as HTMLElement).dataset.project)
        )
      ).toEqual(order.slice(4));
      answer();
      await expect(page.locator(".otk-project-row")).toHaveCount(8);
      await expect(
        page.locator(".otk-server-connection .otk-server-label").first(),
      ).toHaveText(localLabel);
      expect(
        await page.locator(".otk-project-row").evaluateAll((es) =>
          es.map((e) => (e as HTMLElement).dataset.project)
        ),
      ).toEqual(order);
    },
  );
});
