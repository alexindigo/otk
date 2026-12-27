// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { ProjectOrderFrame, ServerFrame } from "@otk/protocol";
import { transformFixtureInbox } from "../../../support/inbox-bulk.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { setTextSize } from "../../pages/text-size.ts";

test.use({ profile: "contract-sessions-inbox" });
const tags = { tag: ["@sessions", "@contracts", "@isolated"] };

const project = (page: Page, directory: string) =>
  page.locator(`.otk-project-row[data-project=${JSON.stringify(directory)}]`);

function listen(page: Page) {
  let order: ProjectOrderFrame | undefined;
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(String(payload)) as ServerFrame;
      if (frame.t === "projects.order") order = frame;
    });
  });
  return () => order?.projects ?? [];
}

test("sessions.sidebar-a2-no-jump-on-reload", tags, async ({
  page,
  isolatedState: state,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await state.product("layout.patch", {
    leftCollapsed: false,
    leftWidth: 360,
    rightCollapsed: true,
  });

  // Use two unvisited projects from the fixture (one per text size) so the timer-appearance check is required.
  const order = listen(page);
  await page.goto(state.url);
  await expect(page.locator(".otk-project-inbox")).toHaveCSS("width", "360px");
  await expect.poll(() => order().length).toBeGreaterThanOrEqual(3);
  const unvisitedDirs = [
    order()[0].directories[0],
    order()[1].directories[0],
  ];
  await expect(project(page, unvisitedDirs[0])).toBeVisible();
  await expect(project(page, unvisitedDirs[1])).toBeVisible();

  // Measure row label width before and after a project timer appears (100% and 150%).
  for (
    const [textScale, targetDir] of [
      ["100", unvisitedDirs[0]],
      ["150", unvisitedDirs[1]],
    ] as const
  ) {
    await setTextSize(state, page, textScale);
    await state.product("layout.patch", { leftWidth: 248 });
    await expect(page.locator(".otk-project-inbox")).toHaveCSS(
      "width",
      "248px",
    );
    const before = await project(page, targetDir).evaluate((row) => ({
      labelWidth: Math.round(
        row.querySelector(".otk-sidebar-label")!.getBoundingClientRect()
          .width * 100,
      ) / 100,
      metaWidth: Math.round(
        row.querySelector(".otk-sidebar-meta")!.getBoundingClientRect()
          .width * 100,
      ) / 100,
      timer: row.querySelector(".otk-project-visit time")?.textContent
        ?.trim() ?? "",
    }));
    expect(
      before.timer,
      `seeded project at ${textScale}% must start without a timer`,
    ).toBe("");
    await state.product("projects.visit", {
      directory: targetDir,
      active: true,
    });
    await expect(
      project(page, targetDir).locator(".otk-project-visit time"),
    ).not.toBeEmpty();
    const after = await project(page, targetDir).evaluate((row) => ({
      labelWidth: Math.round(
        row.querySelector(".otk-sidebar-label")!.getBoundingClientRect()
          .width * 100,
      ) / 100,
      metaWidth: Math.round(
        row.querySelector(".otk-sidebar-meta")!.getBoundingClientRect()
          .width * 100,
      ) / 100,
      timer: row.querySelector(".otk-project-visit time")?.textContent
        ?.trim() ?? "",
    }));
    expect(after.timer).not.toBe("");
    expect(
      after.labelWidth,
      `row label width changed at ${textScale}% when timer appeared`,
    ).toBe(before.labelWidth);
    expect(
      after.metaWidth,
      `row meta width changed at ${textScale}% when timer appeared`,
    ).toBe(before.metaWidth);
  }

  // Also check a long time ("8d 14h") on reload: row name must have its final width from the first painted frame.
  const longTimerDir = unvisitedDirs[0];
  const eightDaysFourteenHoursAgo = Date.now() - (8 * 24 + 14) * 3600_000;
  await setTextSize(state, page, "100");
  await state.product("layout.patch", { leftWidth: 360 });
  await expect(page.locator(".otk-project-inbox")).toHaveCSS("width", "360px");

  // Instrument every animation frame and DOM mutation during reload while prefs is held.
  await page.addInitScript((watchedDir: string) => {
    const samples: Array<{
      inboxWidth: number;
      mainX: number;
      rowLabelWidth: number | null;
      rowMetaWidth: number | null;
      rowTimer: string | null;
    }> = [];
    Object.assign(window, { __sidebarJumpSamples: samples });
    const record = () => {
      const inbox = document.querySelector(".otk-project-inbox");
      const main = document.querySelector(".otk-main");
      if (!inbox || !main) return;
      const inboxWidth = Math.round(inbox.getBoundingClientRect().width * 100) /
        100;
      const mainX = Math.round(main.getBoundingClientRect().x * 100) / 100;
      const row = document.querySelector(
        `.otk-project-row[data-project=${JSON.stringify(watchedDir)}]`,
      );
      const label = row?.querySelector(".otk-sidebar-label");
      const meta = row?.querySelector(".otk-sidebar-meta");
      const time = row?.querySelector(".otk-project-visit time");
      const rowLabelWidth = label
        ? Math.round(label.getBoundingClientRect().width * 100) / 100
        : null;
      const rowMetaWidth = meta
        ? Math.round(meta.getBoundingClientRect().width * 100) / 100
        : null;
      const rowTimer = row ? (time?.textContent?.trim() ?? "") : null;
      const prev = samples.at(-1);
      if (
        !prev || prev.inboxWidth !== inboxWidth || prev.mainX !== mainX ||
        prev.rowLabelWidth !== rowLabelWidth ||
        prev.rowMetaWidth !== rowMetaWidth ||
        prev.rowTimer !== rowTimer
      ) {
        samples.push({
          inboxWidth,
          mainX,
          rowLabelWidth,
          rowMetaWidth,
          rowTimer,
        });
      }
    };
    const tick = () => {
      record();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    new MutationObserver(record).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }, longTimerDir);

  let releasePrefs: (() => void) | undefined;
  let prefsHeld = false;
  await page.routeWebSocket("**/ws", (browser) => {
    const serving = browser.connectToServer();
    const transform = transformFixtureInbox((bulk) =>
      bulk.t === "inbox.snapshot"
        ? {
          ...bulk,
          inbox: {
            ...bulk.inbox,
            projects: bulk.inbox.projects.map((p) =>
              p.directory === longTimerDir
                ? { ...p, lastVisit: eightDaysFourteenHoursAgo }
                : p
            ),
          },
        }
        : bulk
    );
    browser.onMessage((message) => serving.send(message));
    serving.onMessage((message) => {
      const raw = String(message);
      const frame = JSON.parse(raw) as ServerFrame;
      if (frame.t === "prefs") {
        prefsHeld = true;
        releasePrefs = () => browser.send(raw);
        return;
      }
      const next = transform(frame);
      browser.send(next === frame ? raw : JSON.stringify(next));
    });
  });

  await page.reload();
  await expect.poll(() => prefsHeld).toBe(true);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
      ),
  );
  // Resizing stays gated until prefs arrives (booted is still false).
  await expect(page.locator(".otk-inbox-resizer")).toHaveAttribute(
    "tabindex",
    "-1",
  );

  releasePrefs!();
  await expect(page.locator(".otk-project-inbox")).toHaveCSS("width", "360px");
  await expect(page.locator(".otk-inbox-resizer")).toHaveAttribute(
    "tabindex",
    "0",
  );
  await expect(
    project(page, longTimerDir).locator(".otk-project-visit time"),
  ).toHaveText("8d 14h");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      ),
  );

  const result = await page.evaluate((watchedDir: string) => {
    const inbox = document.querySelector(".otk-project-inbox")!;
    const main = document.querySelector(".otk-main")!;
    const row = document.querySelector(
      `.otk-project-row[data-project=${JSON.stringify(watchedDir)}]`,
    )!;
    const label = row.querySelector(".otk-sidebar-label")!;
    const meta = row.querySelector(".otk-sidebar-meta")!;
    return {
      finalInboxWidth: Math.round(inbox.getBoundingClientRect().width * 100) /
        100,
      finalMainX: Math.round(main.getBoundingClientRect().x * 100) / 100,
      finalRowLabelWidth:
        Math.round(label.getBoundingClientRect().width * 100) /
        100,
      finalRowMetaWidth: Math.round(meta.getBoundingClientRect().width * 100) /
        100,
      samples: (window as unknown as {
        __sidebarJumpSamples: Array<{
          inboxWidth: number;
          mainX: number;
          rowLabelWidth: number | null;
          rowMetaWidth: number | null;
          rowTimer: string | null;
        }>;
      }).__sidebarJumpSamples,
    };
  }, longTimerDir);

  expect(result.samples.length).toBeGreaterThan(0);
  for (const sample of result.samples) {
    expect(sample.inboxWidth).toBe(result.finalInboxWidth);
    expect(sample.mainX).toBe(result.finalMainX);
    if (sample.rowLabelWidth !== null) {
      expect(sample.rowLabelWidth).toBe(result.finalRowLabelWidth);
    }
  }
});

