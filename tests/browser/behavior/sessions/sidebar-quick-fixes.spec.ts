// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type {
  ProgramsFrame,
  ProjectOrderFrame,
  ServerFrame,
} from "@otk/protocol";
import { transformFixtureInbox } from "../../../support/inbox-bulk.ts";
import {
  decodeWsTestPayload,
  parseWsTestFrame,
} from "../../../support/ws-frame.ts";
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
      const frame = parseWsTestFrame<ServerFrame>(payload);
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

  // Use two empty projects (one per text size) so the timer-appearance check starts without a timer.
  const order = listen(page);
  await page.goto(state.url);
  await expect(page.locator(".otk-project-inbox")).toHaveCSS("width", "360px");
  await expect.poll(() => order().length).toBeGreaterThanOrEqual(3);
  const parentDir = dirname(order()[0].directories[0]);
  const emptyDirs = [
    join(parentDir, "a2-empty-100"),
    join(parentDir, "a2-empty-150"),
  ];
  for (const directory of emptyDirs) {
    await mkdir(directory, { recursive: true });
    await state.product("projects.add", { directory });
  }
  await expect(project(page, emptyDirs[0])).toBeVisible();
  await expect(project(page, emptyDirs[1])).toBeVisible();

  // Measure row label width before and after a project timer appears (100% and 150%).
  for (
    const [textScale, targetDir] of [
      ["100", emptyDirs[0]],
      ["150", emptyDirs[1]],
    ] as const
  ) {
    await setTextSize(state, page, textScale);
    await state.product("layout.patch", { leftWidth: 216 });
    await expect(page.locator(".otk-project-inbox")).toHaveCSS(
      "width",
      "216px",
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
      `empty project at ${textScale}% must start without a timer`,
    ).toBe("");
    const created = await state.product("session.create", {
      directory: targetDir,
      title: `A2 status timer ${textScale}`,
    });
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
      sessionID: created.id,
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
  const longTimerDir = emptyDirs[0];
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
    const key = `project:${longTimerDir}`;
    const transform = transformFixtureInbox((bulk) =>
      bulk.t === "inbox.snapshot"
        ? {
          ...bulk,
          inbox: {
            ...bulk.inbox,
            entities: bulk.inbox.entities?.[key]
              ? {
                ...bulk.inbox.entities,
                [key]: {
                  ...bulk.inbox.entities[key],
                  stateSince: eightDaysFourteenHoursAgo,
                },
              }
              : bulk.inbox.entities,
          },
        }
        : bulk
    );
    browser.onMessage((message) => serving.send(message));
    serving.onMessage((message) => {
      const raw = decodeWsTestPayload(message);
      const frame = JSON.parse(raw) as ServerFrame;
      if (frame.t === "prefs") {
        prefsHeld = true;
        releasePrefs = () => browser.send(raw);
        return;
      }
      const next = frame.t === "inbox.entities" && frame.entities?.[key]
        ? {
          ...frame,
          entities: {
            ...frame.entities,
            [key]: {
              ...frame.entities[key],
              stateSince: eightDaysFourteenHoursAgo,
            },
          },
        }
        : transform(frame);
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
  // Move to program picker proves the client has the full program list (including hidden empty ones).
  await expect(labels).toHaveText(["Filled"]);
  await project(page, a.directories[0])
    .getByRole("button", { name: /^Project menu for / })
    .click();
  await page.getByRole("menuitem", { name: "Move to program..." }).click();
  await expect(page.getByRole("option", { name: /Empty/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /InactiveOnly/ }))
    .toBeVisible();
  await page.keyboard.press("Escape");
  // Empty, InactiveOnly, and empty Other are all hidden; only Filled is shown.
  await expect(program(page, empty)).toHaveCount(0);
  await expect(program(page, inactiveOnly)).toHaveCount(0);
  await expect(program(page, "none")).toHaveCount(0);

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

test("sessions.sidebar-a4-program-heading-typography", tags, async ({
  page,
  isolatedState: state,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const [a] = await openSidebar(page, state);
  const { id } = await state.product("programs.create", {
    name: "Studio",
    projects: [a.id],
  });
  const label = program(page, id);
  const toggle = label.locator(".otk-section-toggle");
  const name = label.locator(".otk-section-name");
  const projectTitle = project(page, a.directories[0]).locator(
    ".otk-sidebar-title-text",
  );

  for (
    const [textScale, wantLabel, wantHeight, wantProject] of [
      ["100", 10, 30, 13],
      ["150", 15, 45, 19.5],
    ] as const
  ) {
    await setTextSize(state, page, textScale);
    await page.evaluate(() => document.fonts.ready);
    const metrics = await toggle.evaluate((el) => {
      const style = getComputedStyle(el);
      const nameStyle = getComputedStyle(
        el.querySelector(".otk-section-name")!,
      );
      const labelBox = el.closest(".otk-section-label")!
        .getBoundingClientRect();
      return {
        fontSize: parseFloat(style.fontSize),
        fontWeight: Number(style.fontWeight),
        textTransform: nameStyle.textTransform,
        height: Math.round(labelBox.height * 100) / 100,
      };
    });
    const projectSize = await projectTitle.evaluate((el) =>
      parseFloat(getComputedStyle(el).fontSize)
    );
    expect(metrics.fontSize).toBeCloseTo(wantLabel, 1);
    expect(metrics.fontWeight).toBe(400);
    expect(metrics.textTransform).toBe("uppercase");
    expect(metrics.height).toBeGreaterThanOrEqual(wantHeight - 0.5);
    expect(projectSize).toBeCloseTo(wantProject, 1);
    await expect(name).toBeVisible();
  }
});

test("sessions.sidebar-compact-bounds-header-and-tree-lines", tags, async ({
  page,
  isolatedState: state,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const rows = await openSidebar(page, state);
  const [a] = rows;
  await state.product("programs.create", {
    name: "Studio",
    projects: rows.map((row) => row.id),
  });
  await state.product("projects.visit", {
    directory: a.directories[0],
    active: true,
  });

  const inbox = page.locator(".otk-project-inbox");
  const resizer = page.locator(".otk-inbox-resizer");
  await expect(inbox).toHaveCSS("width", "216px");
  await expect(resizer).toHaveAttribute("aria-valuemin", "160");
  await expect(resizer).toHaveAttribute("aria-valuemax", "360");

  // Tree dotted connectors and +/- disclosure boxes share the dimmed --tree-line-color token instead of full-strength --otk-fg-3.
  const connector = await page.evaluate(() => {
    const stem = document.querySelector(".otk-tree-stem-paint") ??
      document.querySelector(".otk-tree-upper") ??
      document.querySelector(".otk-tree-connector");
    const boxSvg = document.querySelector(
      ".otk-project-inbox .otk-disclosure-icon.is-box svg",
    );
    const boxRect = boxSvg?.querySelector("rect") ?? null;
    const boxPath = boxSvg?.querySelector("path") ?? null;
    const probe = document.createElement("span");
    probe.style.color = "var(--tree-line-color)";
    document.body.append(probe);
    const resolvedTreeLine = getComputedStyle(probe).color;
    probe.style.color = "var(--otk-fg-3)";
    const resolvedFg3 = getComputedStyle(probe).color;
    probe.remove();
    const rootStyle = getComputedStyle(document.documentElement);
    return {
      token: rootStyle.getPropertyValue("--tree-line-color").trim(),
      fg3: rootStyle.getPropertyValue("--otk-fg-3").trim(),
      stemBg: stem ? getComputedStyle(stem).backgroundImage : "",
      resolvedTreeLine,
      resolvedFg3,
      boxColor: boxSvg ? getComputedStyle(boxSvg).color : "",
      boxRectStroke: boxRect ? getComputedStyle(boxRect).stroke : "",
      boxPathStroke: boxPath ? getComputedStyle(boxPath).stroke : "",
    };
  });
  expect(connector.token).toContain("color-mix");
  expect(connector.stemBg).toContain("repeating-linear-gradient");
  expect(connector.stemBg).not.toBe("none");
  expect(connector.resolvedTreeLine).not.toBe("");
  expect(connector.resolvedTreeLine).not.toBe(connector.resolvedFg3);
  expect(connector.boxColor).toBe(connector.resolvedTreeLine);
  expect(connector.boxRectStroke).toBe(connector.resolvedTreeLine);
  expect(connector.boxPathStroke).toBe(connector.resolvedTreeLine);
  expect(connector.stemBg).toContain(connector.resolvedTreeLine);

  for (const width of [216, 160] as const) {
    await state.product("layout.patch", { leftWidth: width });
    await expect(inbox).toHaveCSS("width", `${width}px`);
    const report = await page.evaluate(() => {
      const aside = document.querySelector(".otk-project-inbox")!;
      const asideBox = aside.getBoundingClientRect();
      const brand = aside.querySelector(".otk-inbox-brand")!;
      const controls = [
        brand.querySelector(".otk-corner-left")!,
        ...Array.from(brand.querySelectorAll(".otk-history button")),
        brand.querySelector(".otk-add-project")!,
      ].map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      });
      const overlaps: string[] = [];
      for (let i = 0; i < controls.length; i++) {
        for (let j = i + 1; j < controls.length; j++) {
          const x = controls[i], y = controls[j];
          if (
            x.left < y.right - 0.5 && y.left < x.right - 0.5 &&
            x.top < y.bottom - 0.5 && y.top < x.bottom - 0.5
          ) {
            overlaps.push(`${i}:${j}`);
          }
        }
      }
      const rowOverflows = Array.from(
        aside.querySelectorAll(".otk-project-row"),
      ).filter((row) => row.getBoundingClientRect().right > asideBox.right + 1)
        .length;
      const scroller = aside.querySelector(".otk-inbox-scroll")!;
      return {
        asideLeft: asideBox.left,
        asideRight: asideBox.right,
        controls,
        overlaps,
        rowOverflows,
        horizontalScroll: scroller.scrollWidth - scroller.clientWidth,
      };
    });
    expect(report.controls).toHaveLength(4);
    expect(report.overlaps).toEqual([]);
    for (const control of report.controls) {
      expect(control.width).toBeGreaterThanOrEqual(27.5);
      expect(control.left).toBeGreaterThanOrEqual(report.asideLeft - 0.5);
      expect(control.right).toBeLessThanOrEqual(report.asideRight + 0.5);
    }
    expect(report.rowOverflows).toBe(0);
    expect(report.horizontalScroll).toBeLessThanOrEqual(1);
  }
});

for (const [width, height] of [[1440, 1000], [2000, 1196]] as const) {
  test(`sessions.sidebar-a5-sticky-headings-${width}`, tags, async ({
    page,
    isolatedState: state,
  }) => {
    await page.setViewportSize({ width, height });
    await state.product("prefs.set", { key: "animationsOff", value: true });

    // Create enough projects across two programs to overflow Beta past the top at 2000x1196 as well.
    const parent = join(dirname(state.directory), `sticky-${width}`);
    await mkdir(parent, { recursive: true });
    const extraDirs: string[] = [];
    for (let i = 1; i <= 54; i++) {
      const dir = join(parent, `proj-${String(i).padStart(2, "0")}`);
      await mkdir(dir, { recursive: true });
      extraDirs.push(dir);
      await state.product("projects.add", { directory: dir });
    }

    const order = await openSidebar(page, state);
    const byDir = new Map(order.map((p) => [p.directories[0], p.id]));
    const firstBatch = extraDirs.slice(0, 18).map((d) => byDir.get(d)!);
    const secondBatch = extraDirs.slice(18).map((d) => byDir.get(d)!);
    const { id: alpha } = await state.product("programs.create", {
      name: "Alpha",
      projects: firstBatch,
    });
    const { id: beta } = await state.product("programs.create", {
      name: "Beta",
      projects: secondBatch,
    });

    const scroller = page.locator(".otk-inbox-scroll");
    const alphaHeading = program(page, alpha);
    const betaHeading = program(page, beta);
    await expect(alphaHeading).toBeVisible();
    await expect(betaHeading).toBeVisible();

    for (const textScale of ["100", "150"] as const) {
      await setTextSize(state, page, textScale);
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      // Scroll partway through Alpha so Alpha's heading sticks at the scroller top.
      await scroller.evaluate((el) => {
        el.scrollTop = 220;
      });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve())
          ),
      );

      const stuck = await page.evaluate(
        ({ alphaId }) => {
          const scroll = document.querySelector(".otk-inbox-scroll")!;
          const rail = document.querySelector(".otk-sidebar-rail")!;
          const heading = document.querySelector(
            `[data-program=${JSON.stringify(alphaId)}]`,
          )!;
          const sBox = scroll.getBoundingClientRect();
          const hBox = heading.getBoundingClientRect();
          const hit = document.elementFromPoint(
            Math.round(hBox.left + hBox.width / 2),
            Math.round(hBox.top + hBox.height / 2),
          );
          const headingBg = getComputedStyle(heading).backgroundColor;
          const railBg = getComputedStyle(rail).backgroundColor;
          return {
            scrollTop: scroll.scrollTop,
            scrollerTop: Math.round(sBox.top * 100) / 100,
            headingTop: Math.round(hBox.top * 100) / 100,
            headingBottom: Math.round(hBox.bottom * 100) / 100,
            position: getComputedStyle(heading).position,
            hitInsideHeading: !!hit && heading.contains(hit),
            opaqueBg: headingBg === railBg && headingBg !== "rgba(0, 0, 0, 0)",
          };
        },
        { alphaId: alpha },
      );

      expect(stuck.position).toBe("sticky");
      expect(Math.abs(stuck.headingTop - stuck.scrollerTop))
        .toBeLessThanOrEqual(
          1.5,
        );
      expect(stuck.hitInsideHeading).toBe(true);
      expect(stuck.opaqueBg).toBe(true);

      // Keyboard focus on a row scrolled above or behind the sticky heading must not hide under it.
      const firstRowButton = project(page, extraDirs[0]).locator(
        ".otk-project-open",
      );
      await page.evaluate(() =>
        (document.activeElement as HTMLElement | null)?.blur()
      );
      await firstRowButton.focus();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve())
          ),
      );
      const focusCheck = await page.evaluate(
        ({ alphaId, dir }) => {
          const heading = document.querySelector(
            `[data-program=${JSON.stringify(alphaId)}]`,
          )!;
          const row = document.querySelector(
            `.otk-project-row[data-project=${JSON.stringify(dir)}]`,
          )!;
          return {
            headingBottom: heading.getBoundingClientRect().bottom,
            rowTop: row.getBoundingClientRect().top,
          };
        },
        { alphaId: alpha, dir: extraDirs[0] },
      );
      expect(focusCheck.rowTop).toBeGreaterThanOrEqual(
        focusCheck.headingBottom - 1.5,
      );

      // Also test focusing a row directly tucked behind the sticky heading.
      await scroller.evaluate((el) => {
        el.scrollTop = 16;
      });
      await page.evaluate(() =>
        (document.activeElement as HTMLElement | null)?.blur()
      );
      await firstRowButton.focus();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve())
          ),
      );
      const partialFocusCheck = await page.evaluate(
        ({ alphaId, dir }) => {
          const heading = document.querySelector(
            `[data-program=${JSON.stringify(alphaId)}]`,
          )!;
          const row = document.querySelector(
            `.otk-project-row[data-project=${JSON.stringify(dir)}]`,
          )!;
          return {
            headingBottom: heading.getBoundingClientRect().bottom,
            rowTop: row.getBoundingClientRect().top,
          };
        },
        { alphaId: alpha, dir: extraDirs[0] },
      );
      expect(partialFocusCheck.rowTop).toBeGreaterThanOrEqual(
        partialFocusCheck.headingBottom - 1.5,
      );

      // Scroll down into Beta so Alpha gives way and Beta sticks at the top.
      await scroller.evaluate(
        (el, betaId) => {
          const betaEl = document.querySelector(
            `[data-program=${JSON.stringify(betaId)}]`,
          ) as HTMLElement;
          const offset = betaEl.getBoundingClientRect().top -
            el.getBoundingClientRect().top + el.scrollTop;
          el.scrollTop = offset + 120;
        },
        beta,
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve())
          ),
      );
      const handedOff = await page.evaluate(
        ({ alphaId, betaId }) => {
          const scroll = document.querySelector(".otk-inbox-scroll")!;
          const a = document.querySelector(
            `[data-program=${JSON.stringify(alphaId)}]`,
          )!.getBoundingClientRect();
          const b = document.querySelector(
            `[data-program=${JSON.stringify(betaId)}]`,
          )!.getBoundingClientRect();
          const s = scroll.getBoundingClientRect();
          return {
            alphaBottom: Math.round(a.bottom * 100) / 100,
            betaTop: Math.round(b.top * 100) / 100,
            scrollerTop: Math.round(s.top * 100) / 100,
          };
        },
        { alphaId: alpha, betaId: beta },
      );
      expect(
        Math.abs(handedOff.betaTop - handedOff.scrollerTop),
      ).toBeLessThanOrEqual(1.5);
      expect(handedOff.alphaBottom).toBeLessThanOrEqual(
        handedOff.betaTop + 1.5,
      );
    }

    // Drag a project onto a stuck program heading at 100% scale.
    await setTextSize(state, page, "100");
    await scroller.evaluate((el) => {
      el.scrollTop = 180;
    });
    const dragPoint = async (loc: Locator) => {
      const box = (await loc.boundingBox())!;
      return {
        x: Math.round(box.x + box.width / 2),
        y: Math.round(box.y + box.height / 2),
      };
    };
    const sourceRow = project(page, extraDirs[18]);
    await sourceRow.scrollIntoViewIfNeeded();
    const from = await dragPoint(sourceRow);
    const to = await dragPoint(alphaHeading.locator(".otk-section-toggle"));
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await expect(alphaHeading).toHaveClass(/is-drop-target/);
    await page.mouse.up();
    await expect(
      alphaHeading.locator("..").locator(project(page, extraDirs[18])),
    ).toBeVisible();

    // Compact rail stays non-sticky.
    await state.product("layout.patch", { leftCollapsed: true });
    await expect(alphaHeading).toHaveClass(/is-compact/);
    await expect(alphaHeading).toHaveCSS("position", "static");

    const shotDir = process.env.OTK_CAPTURE_SIDEBAR_DIR;
    if (shotDir && width === 1440) {
      await state.product("layout.patch", { leftCollapsed: false });
      await expect(alphaHeading).not.toHaveClass(/is-compact/);
      await page.mouse.move(1, 1);
      for (const dir of extraDirs.slice(0, 6)) {
        await state.product("projects.visit", { directory: dir, active: true });
      }
      await state.product("prefs.set", { key: "theme", value: "otk-dark" });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        "otk-dark",
      );
      await setTextSize(state, page, "100");
      await page.evaluate(() => document.fonts.ready);
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.evaluate(() =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      );
      await page.screenshot({
        path: join(shotDir, "sidebar-rest.png"),
        animations: "disabled",
      });
      await scroller.evaluate((el) => {
        el.scrollTop = 220;
      });
      await page.evaluate(() =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      );
      await page.screenshot({
        path: join(shotDir, "sidebar-sticky-scrolled.png"),
        animations: "disabled",
      });
      await setTextSize(state, page, "150");
      await page.evaluate(() => document.fonts.ready);
      await scroller.evaluate((el) => {
        el.scrollTop = 220;
      });
      await page.evaluate(() =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      );
      await page.screenshot({
        path: join(shotDir, "sidebar-text-150.png"),
        animations: "disabled",
      });
      await setTextSize(state, page, "100");
      await state.product("prefs.set", { key: "theme", value: "otk-light" });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        "otk-light",
      );
      await page.evaluate(() => document.fonts.ready);
      await scroller.evaluate((el) => {
        el.scrollTop = 220;
      });
      await page.evaluate(() =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      );
      await page.screenshot({
        path: join(shotDir, "sidebar-linen.png"),
        animations: "disabled",
      });
    }
  });
}
