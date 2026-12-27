// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type {
  ProgramsFrame,
  ProjectOrderFrame,
  ServerFrame,
} from "@otk/protocol";
import { transformFixtureInbox } from "../../../support/inbox-bulk.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { wire } from "../../fixtures/wire.ts";
import { setTextSize } from "../../pages/text-size.ts";

test.use({ profile: "contract-sessions-inbox" });
const tags = { tag: ["@sessions", "@contracts", "@isolated"] };

const program = (page: Page, id: string) =>
  page.locator(`[data-program=${JSON.stringify(id)}]`);
const project = (page: Page, directory: string) =>
  page.locator(`.otk-project-row[data-project=${JSON.stringify(directory)}]`);

function listen(page: Page) {
  let order: ProjectOrderFrame | undefined;
  let programs: ProgramsFrame | undefined;
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(String(payload)) as ServerFrame;
      if (frame.t === "projects.order") order = frame;
      if (frame.t === "programs") programs = frame;
    });
  });
  return Object.assign(() => order?.projects ?? [], {
    programs: () => programs?.programs ?? [],
  });
}

async function openSidebar(page: Page, state: TestState) {
  const order = listen(page);
  await state.product("layout.patch", { leftCollapsed: false });
  await page.goto(state.url);
  await expect.poll(() => order().length).toBeGreaterThanOrEqual(3);
  return order();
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

test("sessions.sidebar-a1-empty-programs-hidden", tags, async ({
  page,
  isolatedState: state,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const rows = await openSidebar(page, state);
  const [a, b, ...rest] = rows;

  const { id: filled } = await state.product("programs.create", {
    name: "Filled",
    projects: [a.id, ...rest.map((r) => r.id)],
  });
  const { id: empty } = await state.product("programs.create", {
    name: "Empty",
  });
  const { id: inactiveOnly } = await state.product("programs.create", {
    name: "InactiveOnly",
    projects: [b.id],
  });
  await state.product("projects.inactive", {
    directory: b.directories[0],
    inactive: true,
  });

  const labels = page.locator(".otk-section-name");
  // Empty, InactiveOnly, and empty Other are all hidden; only Filled is shown.
  await expect(labels).toHaveText(["Filled"]);
  await expect(program(page, empty)).toHaveCount(0);
  await expect(program(page, inactiveOnly)).toHaveCount(0);
  await expect(program(page, "none")).toHaveCount(0);

  // Move to program picker still lists every program, including hidden empty ones.
  await project(page, a.directories[0])
    .getByRole("button", { name: /^Project menu for / })
    .click();
  await page.getByRole("menuitem", { name: "Move to program..." }).click();
  await expect(page.getByRole("option", { name: /Empty/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /InactiveOnly/ }))
    .toBeVisible();
  await page.keyboard.press("Escape");

  // A program created in this tab stays visible until it gets a project or reload.
  await page.locator(".otk-inbox-scroll").click({
    button: "right",
    position: { x: 45, y: 420 },
  });
  await page.getByRole("menuitem", { name: "New program" }).click();
  const editor = page.getByRole("textbox", { name: "New program" });
  await editor.fill("FreshTab");
  await editor.press("Enter");
  await expect(labels).toHaveText(["Filled", "FreshTab"]);
  const freshLabel = page.locator(".otk-section-label").filter({
    hasText: "FreshTab",
  });
  await freshLabel.hover();
  await expect(
    freshLabel.getByRole("button", { name: "Add project to FreshTab" }),
  ).toBeVisible();

  // Reload hides FreshTab since it still has no projects.
  await page.reload();
  await expect(labels).toHaveText(["Filled"]);

  // Assigning a project to the hidden Empty program brings it back in order.
  await state.product("programs.assign", { project: a.id, program: empty });
  await expect(labels).toHaveText(["Filled", "Empty"]);
  // Moving it back hides Empty again.
  await state.product("programs.assign", { project: a.id, program: filled });
  await expect(labels).toHaveText(["Filled"]);

  // Marking all remaining active projects inactive leaves no empty program headers.
  for (const row of [a, ...rest]) {
    await state.product("projects.inactive", {
      directory: row.directories[0],
      inactive: true,
    });
  }
  await expect(page.locator(".otk-program-group")).toHaveCount(0);
});

test("sessions.sidebar-a1-keyboard-reorder-skips-hidden", tags, async ({
  page,
  isolatedState: state,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const listener = listen(page);
  await state.product("layout.patch", { leftCollapsed: false });
  await page.goto(state.url);
  await expect.poll(() => listener().length).toBeGreaterThanOrEqual(3);
  const [a, b, ...rest] = listener();

  const { id: first } = await state.product("programs.create", {
    name: "First",
    projects: [a.id],
  });
  const { id: hidden } = await state.product("programs.create", {
    name: "HiddenMiddle",
  });
  const { id: second } = await state.product("programs.create", {
    name: "Second",
    projects: [b.id, ...rest.map((r) => r.id)],
  });

  const labels = page.locator(".otk-section-name");
  await expect(labels).toHaveText(["First", "Second"]);

  // One Alt+ArrowDown press swaps First and Second over HiddenMiddle.
  const firstButton = program(page, first).locator(".otk-section-toggle");
  await firstButton.focus();
  await firstButton.press("Alt+ArrowDown");
  await expect(labels).toHaveText(["Second", "First"]);
  await expect.poll(() => {
    const ids = listener.programs().map((p) => p.id);
    return ids.length === 3 && ids.includes(hidden) &&
      ids.indexOf(second) < ids.indexOf(first);
  }).toBe(true);

  // Move down on the last visible program is disabled.
  await program(page, first)
    .getByRole("button", { name: "Program menu for First" })
    .click();
  await expect(page.getByRole("menuitem", { name: "Move down" }))
    .toBeDisabled();
  await page.keyboard.press("Escape");

  // One Alt+ArrowUp press swaps them back.
  await firstButton.focus();
  await firstButton.press("Alt+ArrowUp");
  await expect(labels).toHaveText(["First", "Second"]);
  await expect.poll(() => {
    const ids = listener.programs().map((p) => p.id);
    return ids.length === 3 && ids.includes(hidden) &&
      ids.indexOf(first) < ids.indexOf(second);
  }).toBe(true);
});

for (const order of ["reply-first", "broadcast-first"] as const) {
  test(
    `sessions.sidebar-a1-new-program-survives-${order}`,
    tags,
    async ({ page, isolatedState: state }) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const stream = await wire(page);
      const [a] = await openSidebar(page, state);
      await state.product("programs.create", {
        name: "Existing",
        projects: [a.id],
      });
      await expect(page.locator(".otk-section-name")).toHaveText([
        "Existing",
        "Other",
      ]);

      const name = `Fresh-${order}`;
      await page.locator(".otk-inbox-scroll").click({
        button: "right",
        position: { x: 45, y: 420 },
      });
      await page.getByRole("menuitem", { name: "New program" }).click();
      const editor = page.getByRole("textbox", { name: "New program" });
      await editor.fill(name);

      if (order === "reply-first") {
        stream.hold((frame) => frame.t === "programs");
      } else {
        stream.hold((frame, request) =>
          frame.t === "request.result" && request?.method === "programs.create"
        );
      }

      // Watch every DOM mutation and animation frame from Enter through settlement.
      await page.evaluate((targetName: string) => {
        const counts: number[] = [];
        let started = false;
        const sample = () => {
          const count = Array.from(
            document.querySelectorAll(".otk-section-name"),
          ).filter((el) => el.textContent?.trim() === targetName).length;
          if (!started && count > 0) started = true;
          if (started) counts.push(count);
        };
        const observer = new MutationObserver(sample);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        let active = true;
        const tick = () => {
          sample();
          if (active) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        Object.assign(window, {
          __stopFreshWatch: () => {
            active = false;
            observer.disconnect();
            sample();
            return counts;
          },
        });
      }, name);

      await editor.press("Enter");
      await expect(
        page.locator(".otk-section-label").filter({ hasText: name }),
      ).toBeVisible();
      await expect.poll(() => stream.held.length).toBeGreaterThan(0);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          ),
      );
      stream.release();
      const createdHeading = page.locator(".otk-section-label").filter({
        hasText: name,
      });
      await expect(createdHeading).toBeVisible();
      await expect(createdHeading).not.toHaveAttribute(
        "data-program",
        /^pending:/,
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          ),
      );

      const counts = await page.evaluate(() =>
        (window as unknown as { __stopFreshWatch: () => number[] })
          .__stopFreshWatch()
      );
      expect(counts.length).toBeGreaterThan(0);
      expect(Math.min(...counts), `heading vanished during ${order}`).toBe(1);
      expect(Math.max(...counts), `heading duplicated during ${order}`).toBe(1);
    },
  );
}

