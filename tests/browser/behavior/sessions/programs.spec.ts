// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import type {
  CollectionProjectionReceipt,
  EntityState,
  ProjectOrderFrame,
  ProjectSummary,
  ServerFrame,
} from "@otk/protocol";
import { rewriteFixtureInbox } from "../../../support/inbox-bulk.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  controlledRegion,
  disclosureArrows,
} from "../../contracts/disclosure-contract.ts";

test.use({ profile: "contract-sessions-inbox" });
const tags = { tag: ["@sessions", "@contracts", "@isolated"] };
const programs = (page: Page) => page.locator("[data-program]");
const program = (page: Page, id: string) =>
  page.locator(`[data-program=${JSON.stringify(id)}]`);
const project = (page: Page, directory: string) =>
  page.locator(`.otk-project-row[data-project=${JSON.stringify(directory)}]`);

function listen(page: Page) {
  let order: ProjectOrderFrame | undefined;
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/ws")) return;
    socket.on("framereceived", ({ payload }) => {
      const frame = parseWsTestFrame<ServerFrame>(payload);
      if (frame.t === "projects.order") order = frame;
    });
  });
  return () => order?.projects ?? [];
}

async function openSidebar(page: Page, state: TestState) {
  const order = listen(page);
  await state.product("layout.patch", { leftCollapsed: false });
  await page.goto(state.url);
  await expect.poll(() => order().length).toBeGreaterThanOrEqual(3);
  return order();
}

const members = (page: Page, id: string) =>
  program(page, id).locator("..").locator(
    ".otk-project-row[data-group=active]:not(.is-subproject)",
  );

test.describe("workspace v8 navigation", () => {
  test.use({ profile: "contract-sessions-worktrees" });
  for (const [width, height] of [[2000, 1196], [1440, 1000]]) {
    test(`sessions.v8-navigation-${width}`, tags, async ({
      page,
      isolatedState: state,
    }, info) => {
      await page.setViewportSize({ width, height });
      await state.product("prefs.set", { key: "animationsOff", value: true });
      await state.product("layout.patch", {
        leftCollapsed: false,
        rightCollapsed: true,
      });
      const order = listen(page);
      await openSession(state, page, "tstv1-otk");
      await expect.poll(() => order().length).toBeGreaterThanOrEqual(3);
      const primary = order().find((row) =>
        row.directories.includes(state.directory)
      )!;
      const peer = order().find((row) => row.id !== primary.id)!;
      await state.product("projects.visit", {
        directory: peer.directories[0],
        active: true,
      });
      const created = await state.product("programs.create", {
        name: "Navigation program",
        projects: [primary.id, peer.id],
      });
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Navigation witness",
        sessions: ["tstv1-otk"],
      });
      await openSession(state, page, "tstv1-otk");
      await state.product("layout.patch", { rightCollapsed: true });
      await expect(
        page.locator(".otk-panel-rail-icons [role=tab].is-selected"),
      ).toBeVisible();
      const heading = program(page, created.id);
      const group = heading.locator("..");
      const root = project(page, state.directory);
      const tree = root.locator("xpath=ancestor::section[@data-tree-node][1]");
      const toggle = tree.locator(
        ":scope > .otk-tree-heading > .otk-tree-trigger-slot button",
      );
      const children = tree.locator("..").locator(
        ".otk-project-row.is-subproject",
      );
      await expect(toggle).toBeVisible();
      await expect(heading).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const measurements = [];
      for (const collapsed of [false, true]) {
        await toggle.press(collapsed ? "ArrowLeft" : "ArrowRight");
        await expect(toggle).toHaveAttribute(
          "aria-expanded",
          String(!collapsed),
        );
        if (collapsed) await expect(children).toHaveCount(0);
        else await expect(children.first()).toBeVisible();
        const rows = await group.locator(
          ".otk-tree-heading:has(> .otk-project-row)",
        ).evaluateAll((rows) =>
          rows.map((row) => {
            const rect = (element: Element) => {
              const box = element.getBoundingClientRect();
              return {
                left: box.left,
                right: box.right,
                top: box.top,
                bottom: box.bottom,
                cx: box.x + box.width / 2,
                cy: box.y + box.height / 2,
                width: box.width,
                height: box.height,
              };
            };
            const junction = row.querySelector(":scope > .otk-tree-junction")!;
            const guides = Array.from(row.querySelectorAll(
              ":scope > .otk-tree-lanes > .otk-tree-lane",
            ));
            const last = guides.at(-1)!;
            const frame = row.querySelector(".otk-project-row")!;
            const box = row.querySelector(".otk-tree-trigger-slot svg");
            const leafBox = row.querySelector(".otk-tree-trigger-slot");
            const style = getComputedStyle(frame);
            return {
              depth: Number(row.getAttribute("data-tree-depth")),
              box: box ? rect(box) : undefined,
              leafControl: !!leafBox,
              junction: rect(junction),
              guide: rect(last),
              guideState: last.className,
              guideConnector: rect(last.querySelector(".otk-tree-connector")!),
              connector: rect(junction.querySelector(".otk-tree-connector")!),
              frame: rect(frame),
              heading: rect(row),
              lamps: frame.querySelectorAll(".otk-status-light").length,
              lampGap: rect(frame.querySelector(".otk-status-light")!).left -
                rect(junction).right,
              artwork: frame.querySelectorAll(".otk-sidebar-icon").length,
              marks: row.querySelectorAll(".otk-tree-selection").length,
              selected: frame.classList.contains("is-selected"),
              fill: style.backgroundColor,
              shadow: style.boxShadow,
            };
          })
        );
        const close = (actual: number, expected: number) =>
          expect(
            Math.abs(actual - expected),
            JSON.stringify({ actual, expected }),
          )
            .toBeLessThanOrEqual(1);
        const boxSize = rows.find((row) => row.box)?.box?.width ??
          (await toggle.locator("svg").boundingBox())!.width;
        const section = await heading.locator(".otk-disclosure-icon svg")
          .boundingBox();
        const stem = await heading.locator(".otk-tree-heading-stem > span")
          .boundingBox();
        const headingBox = (await heading.boundingBox())!;
        await info.attach(
          `navigation-raw-${collapsed ? "collapsed" : "expanded"}`,
          {
            body: JSON.stringify({
              width,
              height,
              collapsed,
              rows,
              section,
              stem,
            }),
            contentType: "application/json",
          },
        );
        expect(rows.length).toBeGreaterThanOrEqual(2);
        expect(section).not.toBeNull();
        expect(stem).not.toBeNull();
        close(stem!.x + stem!.width / 2, section!.x + section!.width / 2);
        close(stem!.y, section!.y + section!.height);
        close(stem!.y + stem!.height, headingBox.y + headingBox.height);
        close(rows[0].guide.top, headingBox.y + headingBox.height);
        const parentAxes: Record<number, number> = {
          0: section!.x + section!.width / 2,
        };
        for (const row of rows) {
          expect(row.lamps).toBe(1);
          expect(row.artwork).toBe(0);
          expect(row.marks).toBe(0);
          close(row.lampGap, 4);
          close(row.guide.cx, parentAxes[row.depth - 1]);
          parentAxes[row.depth] = row.junction.cx;
          close(row.frame.left, row.junction.left);
          close(row.frame.right, row.heading.right);
          close(row.frame.height, row.heading.height);
          close(row.guideConnector.left, row.guide.cx);
          close(row.guideConnector.right, row.connector.left);
          close(row.guideConnector.cy, row.connector.cy);
          close(
            row.connector.right,
            row.box?.left ?? row.junction.cx + boxSize / 2,
          );
          if (!row.box) expect(row.leafControl).toBe(false);
          if (row.depth === 1) {
            close(row.guide.cx, section!.x + section!.width / 2);
          }
          if (row.selected) {
            expect(row.fill).toBe("rgba(0, 0, 0, 0)");
            expect(row.shadow).toContain("1.5px");
          }
        }
        expect(rows.filter((row) => row.depth === 1).at(-1)!.guideState)
          .toContain("is-elbow");
        const chip = page.locator(".otk-project-chip-trigger");
        await expect(chip.locator(".otk-project-avatar")).toHaveCount(0);
        await expect(chip.locator(".otk-status-light")).toHaveCount(1);
        await expect(chip.locator(".otk-status-light")).toHaveAttribute(
          "data-state",
          (await root.locator(".otk-status-light").getAttribute("data-state"))!,
        );
        const [headerLamp, rowLamp] = await Promise.all([
          chip.locator(".otk-status-light").boundingBox(),
          root.locator(".otk-status-light").boundingBox(),
        ]);
        close(headerLamp!.width, rowLamp!.width);
        close(headerLamp!.height, rowLamp!.height);
        for (
          const selector of [
            ".otk-project-row.is-selected",
            ".otk-task-list [role=tab].is-selected",
            ".otk-session-crumb.is-current:visible",
            ".otk-panel-rail-icons [role=tab].is-selected",
          ]
        ) {
          const selected = page.locator(selector);
          await expect(selected).toHaveCount(1);
          await expect(selected).toHaveClass(/otk-navigation/);
          await expect(selected).toHaveCSS(
            "background-color",
            "rgba(0, 0, 0, 0)",
          );
          const shadow = await selected.evaluate((el) =>
            getComputedStyle(el).boxShadow
          );
          expect(shadow).toContain("inset");
          expect(shadow).toContain("1.5px");
        }
        const beforeHover = (await root.boundingBox())!;
        await root.hover();
        const hoverBounds = (await root.boundingBox())!;
        close(hoverBounds.width, beforeHover.width);
        close(hoverBounds.height, beforeHover.height);
        const hoverShadow = await root.evaluate((el) =>
          getComputedStyle(el).boxShadow
        );
        expect(hoverShadow).toContain("1.5px");
        await page.mouse.move(0, 0);
        measurements.push({
          width,
          height,
          collapsed,
          rows,
          section,
          stem,
          headerLamp,
          rowLamp,
          hoverShadow,
          hoverBounds,
        });
        await page.screenshot({
          path: info.outputPath(
            `v8-navigation-${width}-${
              collapsed ? "collapsed" : "expanded"
            }-dark.png`,
          ),
          animations: "disabled",
        });
      }
      await root.getByRole("button", { name: /^Project menu for / }).click();
      await page.getByRole("menuitem", { name: "Move to program..." }).click();
      const choice = page.getByRole("option", {
        name: /Navigation program/,
        selected: true,
      });
      await expect(choice).toBeVisible();
      await expect(choice).not.toHaveClass(/otk-navigation/);
      await expect(choice).toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)",
      );
      const choicePaint = await choice.evaluate((el) => ({
        shadow: getComputedStyle(el).boxShadow,
        pointer: getComputedStyle(el, "::before").backgroundColor,
        pointerWidth: getComputedStyle(el, "::before").width,
        pointerHeight: getComputedStyle(el, "::before").height,
      }));
      expect(choicePaint.shadow).toBe("none");
      expect(choicePaint.pointer).not.toBe("rgba(0, 0, 0, 0)");
      expect(choicePaint.pointerWidth).toBe("3px");
      expect(choicePaint.pointerHeight).toBe("14px");
      await page.keyboard.press("Escape");
      const title = root.locator(".otk-project-open");
      await title.focus();
      await page.keyboard.press("ArrowRight");
      await expect(root).toHaveCSS("outline-width", "2px");
      if (width === 1440) {
        await state.product("prefs.set", { key: "theme", value: "otk-light" });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          "otk-light",
        );
        await page.screenshot({
          path: info.outputPath("v8-navigation-1440-expanded-linen.png"),
          animations: "disabled",
        });
      }
      await state.product("layout.patch", { leftCollapsed: true });
      const inbox = page.locator(".otk-project-inbox");
      await expect(inbox).toHaveAttribute("data-collapsed", "true");
      const compactRows = await group.locator(
        ".otk-tree-heading:has(> .otk-project-row)",
      ).evaluateAll((rows) => {
        const rect = (element: Element) => {
          const box = element.getBoundingClientRect();
          return {
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            cx: box.x + box.width / 2,
            cy: box.y + box.height / 2,
            width: box.width,
            height: box.height,
          };
        };
        const rail = rect(document.querySelector(".otk-project-inbox")!);
        return rows.map((row) => {
          const frame = row.querySelector(".otk-project-row")!;
          const lamp = frame.querySelector(".otk-lamp-body")!;
          const style = getComputedStyle(frame);
          return {
            rail,
            frame: rect(frame),
            lamp: rect(lamp),
            selected: frame.classList.contains("is-selected"),
            fill: style.backgroundColor,
            shadow: style.boxShadow,
          };
        });
      });
      expect(compactRows.length).toBeGreaterThanOrEqual(2);
      expect(compactRows.filter((row) => row.selected)).toHaveLength(1);
      for (const row of compactRows) {
        expect(
          Math.abs(row.frame.cx - row.lamp.cx),
          JSON.stringify({ frame: row.frame, lamp: row.lamp }),
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(row.frame.cy - row.lamp.cy),
          JSON.stringify({ frame: row.frame, lamp: row.lamp }),
        ).toBeLessThanOrEqual(1);
        expect(row.lamp.left).toBeGreaterThanOrEqual(row.frame.left);
        expect(row.lamp.right).toBeLessThanOrEqual(row.frame.right);
        expect(row.lamp.top).toBeGreaterThanOrEqual(row.frame.top);
        expect(row.lamp.bottom).toBeLessThanOrEqual(row.frame.bottom);
        expect(row.frame.left).toBeGreaterThanOrEqual(row.rail.left);
        expect(row.frame.right).toBeLessThanOrEqual(row.rail.right);
        if (row.selected) {
          expect(row.fill).toBe("rgba(0, 0, 0, 0)");
          expect(row.shadow).toContain("inset");
          expect(row.shadow).toContain("1.5px");
        }
      }
      await info.attach("navigation-geometry", {
        body: JSON.stringify({ measurements, compactRows }, null, 2),
        contentType: "application/json",
      });
    });
  }
});

test.describe("D129 project program choice", () => {
  test.use({ profile: "contract-sessions-program-owners" });
  test("sessions.programs-choice-survives-regrouping", tags, async (
    { page, isolatedState: state },
    info,
  ) => {
    await state.product("layout.patch", { leftCollapsed: false });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    const stream = await wire(page);
    await state.product("programs.auto", { value: true });
    await page.goto(state.url);
    const primary = programs(page).filter({ hasText: "primary-owner" });
    const foreign = programs(page).filter({ hasText: "foreign-owner" });
    const row = project(page, state.directory);
    const foreignRow = project(
      page,
      state.directory.replace(/\/otk$/, "/atmosphera"),
    );
    const inGroup = (label: Locator, item = row) =>
      label.locator("..").locator(item);
    await expect(inGroup(primary)).toBeVisible();
    await expect(inGroup(foreign, foreignRow)).toBeVisible();

    const openPicker = async () => {
      await row.getByRole("button", { name: /^Project menu for / }).click();
      await page.getByRole("menuitem", { name: "Move to program..." }).click();
    };
    await openPicker();
    const destination = page.getByRole("option", { name: /foreign-owner/ });
    await expect(destination).toBeVisible();
    if (process.env.OTK_CAPTURE_PROGRAM_CHOICES === "1") {
      for (
        const [name, theme] of [
          ["dark", "otk-dark"],
          ["linen", "otk-light"],
          ["stone", "otk-light-stone"],
        ]
      ) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: info.outputPath(`d129-program-picker-${name}.png`),
        });
      }
    }
    const pickerBadge = await destination.getByText("Auto", { exact: true })
      .count();
    await destination.click();
    await expect(inGroup(foreign)).toBeVisible();
    await state.product("programs.auto", { value: false });
    await expect(primary).toHaveCount(0);
    await expect(inGroup(foreign)).toBeVisible();
    await expect(inGroup(program(page, "none"), foreignRow)).toBeVisible();
    await state.product("programs.auto", { value: true });
    await expect(inGroup(foreign, foreignRow)).toBeVisible();
    await expect(inGroup(foreign)).toBeVisible();
    await openPicker();
    stream.hold((value, request) =>
      value.t === "programs" ||
      value.t === "request.result" && request?.method === "programs.assign"
    );
    await page.getByRole("option", { name: /Other/ }).click();
    await expect(inGroup(foreign)).toHaveAttribute("aria-busy", "true");
    stream.release();
    await expect(inGroup(primary)).toBeVisible();
    await expect(row).not.toHaveAttribute("aria-busy", "true");
    expect(pickerBadge).toBe(0);
    await expect(programs(page).getByText("Auto", { exact: true })).toHaveCount(
      0,
    );
  });
});

test.describe("D84 and D129 receipt projection", () => {
  test.use({ profile: "contract-sessions-program-owners" });
  for (const variant of ["manual-fallback", "automatic-dismissal"] as const) {
    test(`sessions.programs-delete-receipt-${variant}`, tags, async ({
      page,
      isolatedState: state,
    }) => {
      await state.product("layout.patch", { leftCollapsed: false });
      let release: (() => void) | undefined;
      let heldKey: string | undefined;
      let receipted = false;
      let receipt: CollectionProjectionReceipt | undefined;
      let programsFrame: Extract<ServerFrame, { t: "programs" }> | undefined;
      await page.routeWebSocket("**/ws", (browser) => {
        const serving = browser.connectToServer();
        browser.onMessage((message) => {
          const request = parseWsTestFrame(message);
          if (request.t === "request" && request.method === "programs.delete") {
            heldKey = request.ref.key;
            release = () => serving.send(message);
          } else serving.send(message);
        });
        serving.onMessage((message) => {
          const frame = parseWsTestFrame<ServerFrame>(message);
          if (frame.t === "programs") {
            if (heldKey) return; // Receipt alone must paint the new projects.
            programsFrame = frame;
          }
          if (frame.t === "request.result" && frame.ref.key === heldKey) {
            receipted = frame.outcome.ok;
            if (frame.outcome.ok) {
              receipt = frame.outcome.result as CollectionProjectionReceipt;
            }
          }
          browser.send(message);
        });
      });
      const order = listen(page);
      await page.goto(state.url);
      const primary = () =>
        order().find((row) => row.directories.includes(state.directory));
      const foreignPath = state.directory.replace(/\/otk$/, "/atmosphera");
      const foreign = () =>
        order().find((row) => row.directories.includes(foreignPath));
      await expect.poll(() => !!primary() && !!foreign()).toBe(true);
      await state.product("programs.auto", { value: true });
      const automatic = () =>
        programsFrame?.programs.find((row) => row.owner === "primary-owner");
      await expect.poll(() => !!automatic()).toBe(true);
      const fallbackID = automatic()!.id;
      const id = variant === "manual-fallback"
        ? (await state.product("programs.create", {
          name: "Temporary",
          projects: [primary()!.id],
        })).id
        : fallbackID;
      const checkout = variant === "manual-fallback"
        ? state.directory
        : foreignPath;
      let foreignOwnerID: string | undefined;
      if (variant === "automatic-dismissal") {
        foreignOwnerID = programsFrame!.programs.find((row) =>
          row.owner === "foreign-owner"
        )!.id;
        // Other is rendered as a section only while some program remains.
        await state.product("programs.create", { name: "Unrelated program" });
        await state.product("programs.assign", {
          project: foreign()!.id,
          program: id,
        });
      }
      const group = program(page, id);
      const row = project(page, checkout);
      await expect(group.locator("..").locator(row)).toBeVisible();
      await group.getByRole("button", { name: /^Program menu for / }).click();
      await page.getByRole("menuitem", { name: "Delete program..." }).click();
      await page.getByRole("dialog").getByRole("button", {
        name: "Delete program",
        exact: true,
      }).click();
      await expect.poll(() => Boolean(release)).toBe(true);
      await expect(group).toHaveAttribute("aria-busy", "true");
      await expect(group.locator("..").locator(row)).toBeVisible();
      release!();
      await expect.poll(() => receipted).toBe(true);
      await expect(group).toHaveCount(0);
      const destination = foreignOwnerID ?? fallbackID;
      const projectID = variant === "manual-fallback"
        ? primary()!.id
        : foreign()!.id;
      expect(receipt?.projection?.programs?.members[projectID]).toEqual({
        program: destination,
        by: "auto",
      });
      await expect(program(page, destination).locator("..").locator(row))
        .toBeVisible();
      if (variant === "automatic-dismissal") {
        await expect(
          program(page, "none").locator("..").locator(
            project(page, state.directory),
          ),
        ).toBeVisible();
      }
    });
  }
});

test("sessions.programs-labels-and-collapsed-lamp", tags, async ({
  page,
  isolatedState: state,
}) => {
  const order = listen(page);
  await state.product("layout.patch", { leftCollapsed: false });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(state.url);
  await expect.poll(() => order().length).toBeGreaterThanOrEqual(3);
  const member = order()[0];
  const { id } = await state.product("programs.create", {
    name: "A program with a name that has no room to wrap at narrow widths",
    projects: [member.id],
  });
  const label = program(page, id),
    button = label.locator(".otk-section-toggle");
  const lamp = label.locator(".otk-status-light");
  const row = project(page, member.directories[0]);
  await disclosureArrows(button, true);
  const region = await controlledRegion(button);
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(lamp).toHaveCount(0);
  await expect(programs(page).last()).toHaveAttribute("data-program", "none");
  await expect(row).toBeVisible();
  const rollup = await row.getAttribute("data-rollup");
  const geometry = await label.evaluate((el) => {
    const slot = el.querySelector(".otk-disclosure-icon")!;
    const icon = slot.querySelector("svg")!.getBoundingClientRect();
    const box = slot.getBoundingClientRect();
    const owner = document.getElementById(
      el.querySelector(".otk-section-toggle")!.getAttribute("aria-controls")!,
    )!;
    const lane = owner.querySelector(".otk-tree-lanes > .otk-tree-lane")!
      .getBoundingClientRect();
    return {
      axis: Math.abs((icon.left + icon.right - lane.left - lane.right) / 2),
      symmetry: Math.abs(icon.left - box.left - (box.right - icon.right)),
      nowrap: getComputedStyle(el.querySelector(".otk-section-name")!)
        .whiteSpace,
    };
  });
  expect(geometry.axis).toBeLessThanOrEqual(0.5);
  expect(geometry.symmetry).toBeLessThanOrEqual(1);
  expect(geometry.nowrap).toBe("nowrap");
  await button.press("Enter");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(label).toHaveAttribute("data-rollup", rollup!);
  await expect(lamp).toHaveCount(1);
  await expect(row).toBeHidden();
  await expect(region).toBeHidden();
  await expect(region.getByRole("button")).toHaveCount(0);
  await page.reload();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await state.product("layout.patch", { leftCollapsed: true });
  await expect(label).toHaveClass(/is-compact/);
  await expect(lamp).toHaveCount(1);
  await button.click();
  await expect(row).toBeVisible();
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await button.press("ArrowLeft");
  await expect(row).toBeHidden();
  await expect(button).toBeFocused();
});

test(
  "sessions.programs-move-to-program-menu",
  tags,
  async ({ page, browser, isolatedState: state }) => {
    const [row] = await openSidebar(page, state);
    const from = project(page, row.directories[0]);
    const { id } = await state.product("programs.create", {
      name: "Atmosphera",
    });
    await state.product("programs.create", { name: "Workbench" });
    const other = await browser.newContext();
    try {
      const second = await other.newPage();
      await second.goto(state.url);
      // Prove the second tab has loaded the program list before checking absence.
      const secondRow = project(second, row.directories[0]);
      await expect(secondRow).toBeVisible();
      await secondRow.getByRole("button", { name: /^Project menu for / })
        .click();
      await second.getByRole("menuitem", { name: "Move to program..." })
        .click();
      await expect(second.getByRole("option", { name: /Atmosphera/ }))
        .toBeVisible();
      await expect(second.getByRole("option", { name: /Workbench/ }))
        .toBeVisible();
      await second.keyboard.press("Escape");
      await expect(program(second, id)).toHaveCount(0);
      await from.getByRole("button", { name: /^Project menu for / }).click();
      await page.getByRole("menuitem", { name: "Move to program..." }).click();
      const search = page.getByPlaceholder("Find a program");
      await expect(search).toBeFocused();
      await expect(page.getByRole("option", { name: /Other/ })).toBeVisible();
      await expect(page.getByRole("button", { name: "New program..." }))
        .toBeVisible();
      await search.fill("atmos");
      await expect(page.getByRole("option", { name: /Workbench/ })).toHaveCount(
        0,
      );
      await search.press("Enter");
      await expect(members(page, id)).toHaveAttribute(
        "data-project",
        row.directories[0],
      );
      await expect(members(second, id)).toHaveAttribute(
        "data-project",
        row.directories[0],
      );
      await from.getByRole("button", { name: /^Project menu for / }).click();
      await page.getByRole("menuitem", { name: "Move to program..." }).click();
      await page.getByRole("button", { name: "New program..." }).click();
      const editor = page.getByRole("textbox", { name: "New program" });
      await expect(editor).toBeFocused();
      await editor.fill("Fresh program");
      await editor.press("Enter");
      await expect(
        page.locator(".otk-program-group").filter({ hasText: "Fresh program" })
          .locator(".otk-project-row"),
      ).toHaveAttribute("data-project", row.directories[0]);
    } finally {
      await other.close();
    }
  },
);

test(
  "sessions.programs-new-rename-delete",
  tags,
  async ({ page, isolatedState: state }) => {
    const [row, secondRow] = await openSidebar(page, state);
    const { id } = await state.product("programs.create", {
      name: "Atmosphera",
      projects: [row.id],
    });
    await state.product("programs.create", {
      name: "Workbench",
      projects: [secondRow.id],
    });
    const labels = page.locator(".otk-section-name");
    const create = async () => {
      await page.locator(".otk-inbox-scroll").click({
        button: "right",
        position: { x: 45, y: 420 },
      });
      await page.getByRole("menuitem", { name: "New program" }).click();
      return page.getByRole("textbox", { name: "New program" });
    };
    await expect(labels).toHaveText(["Atmosphera", "Workbench", "Other"]);
    const cancelled = await create();
    await cancelled.fill("Not created");
    await cancelled.press("Escape");
    await expect(labels).toHaveText(["Atmosphera", "Workbench", "Other"]);
    const field = await create();
    await field.fill("Notes");
    await field.press("Enter");
    await expect(labels).toHaveText([
      "Atmosphera",
      "Workbench",
      "Notes",
      "Other",
    ]);
    const menu = () =>
      program(page, id).getByRole("button", {
        name: "Program menu for Atmosphera",
      }).click();
    await menu();
    await expect(page.getByRole("menuitem", { name: "Move up" }))
      .toBeDisabled();
    await page.getByRole("menuitem", { name: "Move down" }).click();
    await expect(labels).toHaveText([
      "Workbench",
      "Atmosphera",
      "Notes",
      "Other",
    ]);
    // The order can paint before Move down settles and closes its menu.
    await page.getByRole("menu", { name: "Program menu for Atmosphera" })
      .waitFor({ state: "hidden" });
    await menu();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    const rename = page.getByRole("textbox", { name: "Rename program" });
    await rename.fill("Studio");
    await rename.press("Enter");
    await expect(labels).toHaveText(["Workbench", "Studio", "Notes", "Other"]);
    await program(page, id).getByRole("button", {
      name: "Program menu for Studio",
    }).click();
    await page.getByRole("menuitem", { name: "Delete program..." }).click();
    const dialog = page.getByRole("dialog", {
      name: 'Delete program "Studio"?',
    });
    await expect(dialog).toContainText("Its 1 project moves to Other.");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await dialog.getByRole("button", { name: "Delete program", exact: true })
      .click();
    await expect(program(page, id)).toHaveCount(0);
    await expect(members(page, "none").first()).toHaveAttribute(
      "data-project",
      row.directories[0],
    );
  },
);

test("sessions.programs-drag", tags, async ({ page, isolatedState: state }) => {
  let assignKey: string | undefined;
  let releaseAssignment: (() => void) | undefined;
  await page.routeWebSocket("**/ws", (browser) => {
    const serving = browser.connectToServer();
    browser.onMessage((message) => {
      const request = parseWsTestFrame(message);
      if (request.t === "request" && request.method === "programs.assign") {
        assignKey ??= request.ref.key;
      }
      serving.send(message);
    });
    serving.onMessage((message) => {
      const frame = parseWsTestFrame<ServerFrame>(message);
      if (frame.t === "request.result" && frame.ref.key === assignKey) {
        releaseAssignment = () => browser.send(message);
      } else browser.send(message);
    });
  });
  const [a, b, c, d] = await openSidebar(page, state);
  const { id: studio } = await state.product("programs.create", {
    name: "Studio",
    projects: [a.id],
  });
  const { id: lab } = await state.product("programs.create", {
    name: "Lab",
    projects: [b.id, c.id, d.id],
  });
  const places = () =>
    programs(page).evaluateAll((elements) =>
      elements.map((e) => e.getAttribute("data-program"))
    );
  const paths = (id: string) =>
    members(page, id).evaluateAll((elements) =>
      elements.map((e) => e.getAttribute("data-project"))
    );
  const [ap, bp, cp, dp] = [a, b, c, d].map((row) => row.directories[0]);
  const button = (id: string) =>
    program(page, id).locator(".otk-section-toggle");
  const point = async (loc: Locator, edge = false) => {
    const { x, y, width, height } = (await loc.boundingBox())!;
    return {
      x: Math.round(x + width / 2),
      y: Math.round(y + (edge ? 3 : height / 2)),
    };
  };
  const drag = async (source: Locator, target: Locator, edge = false) => {
    const from = await point(source), to = await point(target, edge);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
  };
  await expect.poll(() => paths(lab)).toEqual([bp, cp, dp]);
  await drag(project(page, cp), button(studio));
  await expect(program(page, studio)).toHaveClass(/is-drop-target/);
  expect(await paths(studio)).toEqual([ap]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(program(page, studio)).not.toHaveClass(/is-drop-target/);
  expect(await paths(lab)).toEqual([bp, cp, dp]);
  await drag(project(page, cp), button(studio));
  await page.mouse.up();
  try {
    await expect.poll(() => paths(studio)).toEqual([ap, cp]);
    await expect.poll(() => !!releaseAssignment).toBe(true);
    // A new pointer gesture can start after the order has painted, even
    // while the previous move's receipt is still in flight.
    await drag(project(page, bp), project(page, cp), true);
    await expect(page.locator(".otk-project-drop")).toHaveCount(1);
  } finally {
    releaseAssignment?.();
  }
  await page.mouse.up();
  await expect.poll(() => paths(studio)).toEqual([ap, bp, cp]);
  await drag(button(lab), button(studio), true);
  await expect(page.locator(".otk-project-drop")).toHaveCount(1);
  await page.mouse.up();
  await expect.poll(places).toEqual([lab, studio]);
  await button(studio).focus();
  await button(studio).press("Alt+ArrowUp");
  await expect.poll(places).toEqual([studio, lab]);
  await project(page, ap).locator(".otk-project-open").press("Alt+ArrowDown");
  await expect.poll(() => paths(studio)).toEqual([bp, ap, cp]);

  async function touchPoint(loc: Locator, label: string) {
    let hit: { x: number; y: number } | null;
    await expect.poll(async () => {
      hit = await loc.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const point = {
          x: Math.round(x + width / 2),
          y: Math.round(y + height / 2),
        };
        return el.contains(document.elementFromPoint(point.x, point.y))
          ? point
          : null;
      });
      return hit;
    }, { message: `Touch point hits ${label}` }).not.toBeNull();
    return hit!;
  }

  const touch = await page.context().newCDPSession(page);
  try {
    const source = project(page, cp);
    await source.scrollIntoViewIfNeeded();
    const from = await touchPoint(source, cp);
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [from],
    });
    await expect(page.locator(".otk-project-tree").filter({ has: source }))
      .toHaveClass(/\bis-lifted\b/);
    await expect(page.locator(".is-lifted")).toHaveCount(1);
    const to = await touchPoint(button(lab), "Lab");
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [to],
    });
    await expect(program(page, lab)).toHaveClass(/is-drop-target/);
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect.poll(() => paths(lab)).toEqual([dp, cp]);
  } finally {
    await touch.detach();
  }
});

test(
  "sessions.programs-no-reorder-on-load",
  tags,
  async ({ page, isolatedState: state }) => {
    const [a, b, c] = await openSidebar(page, state);
    const { id: studio } = await state.product("programs.create", {
      name: "Studio",
      projects: [a.id, c.id],
    });
    const { id: lab } = await state.product("programs.create", {
      name: "Lab",
      projects: [b.id],
    });
    await expect(program(page, lab)).toBeVisible();
    const read = () =>
      Array.from(
        document.querySelectorAll(
          "[data-program], .otk-project-row[data-group=active]:not(.is-subproject)",
        ),
      )
        .map((node) =>
          node.getAttribute("data-program") ?? node.getAttribute("data-project")
        );
    const want = await page.evaluate(read);
    expect(want.slice(0, 6)).toEqual([
      studio,
      a.directories[0],
      c.directories[0],
      lab,
      b.directories[0],
      "none",
    ]);
    await page.addInitScript(() => {
      const trace: Array<Array<string | null>> = [];
      Object.assign(window, { programOrderTrace: trace });
      new MutationObserver(() => {
        const seen = Array.from(
          document.querySelectorAll(
            "[data-program], .otk-project-row[data-group=active]:not(.is-subproject)",
          ),
        )
          .map((node) =>
            node.getAttribute("data-program") ??
              node.getAttribute("data-project")
          );
        if (
          seen.length && JSON.stringify(seen) !== JSON.stringify(trace.at(-1))
        ) trace.push(seen);
      }).observe(document, {
        childList: true,
        attributes: true,
        subtree: true,
      });
    });
    const stream = await wire(page);
    stream.hold((frame) => frame.t === "programs");
    // Clear browser LocalCache to exercise the uncached cold-load no-reorder contract.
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
    await page.reload();
    await expect.poll(() => {
      const release = stream.held[0];
      const hasRows = stream.received.some((frame) =>
        frame.t === "inbox.snapshot"
      );
      return !!release && hasRows;
    }).toBe(true);
    expect(await page.evaluate(read)).toEqual([]);
    stream.release();
    await expect.poll(() => page.evaluate(read)).toEqual(want);
    const trace = await page.evaluate(() =>
      (window as unknown as { programOrderTrace: string[][] }).programOrderTrace
    );
    expect(trace).toEqual([want]);
  },
);

test(
  "sessions.programs-clone-under-project",
  tags,
  async ({ page, isolatedState: state }) => {
    const source = "/workspace/configqml",
      clone = "/workspace/configqml.view-refresh-clone";
    // WP (a)'s real Git upgrade fixture proves production of this topology. Hide
    // unrelated native rows here and drive the consumer with that owner contract,
    // including different repoIDs so native identity cannot stand in for group.
    const summaries: Record<string, ProjectSummary> = Object.fromEntries(
      [source, clone].map((directory, index) => [directory, {
        directory,
        authority: "current",
        availability: "present",
        hasSessions: true,
        status: "finished",
        sessionCount: 1,
        unseenCount: 1,
        lastActivity: 1,
        topology: {
          repoID: `native-${index}`,
          group: "github.com/fixture-owner/configqml",
          canonicalRoot: source,
          leafDirectory: directory,
          ...(index ? { parentDirectory: source } : {}),
        },
      }]),
    );
    const entities: Record<string, EntityState> = Object.fromEntries([
      { kind: "project", id: source },
      { kind: "project", id: clone },
      { kind: "program", id: "auto" },
    ].map((
      { kind, id },
    ) => [
      `${kind}:${id}`,
      {
        kind,
        id,
        state: "finished",
        previous: "none",
        counts: { working: 0, blocked: 0, finished: 1, unseen: 1 },
      } as EntityState,
    ]));
    await state.product("layout.patch", { leftCollapsed: false });
    await page.routeWebSocket("**/ws", (browser) => {
      const serving = browser.connectToServer();
      const rewrite = rewriteFixtureInbox({
        projects: [source, clone].map((directory) => ({
          directory,
          added: true,
          inactive: false,
          lastVisit: 1,
        })),
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries,
        entities,
      });
      serving.onMessage((message) => {
        const frame = parseWsTestFrame<ServerFrame>(message);
        const send = (value: unknown) => browser.send(JSON.stringify(value));
        if (frame.t === "projects.order") {
          send({
            ...frame,
            projects: [{ id: "configqml", directories: [source, clone] }],
          });
        } else if (frame.t === "programs") {
          send({
            ...frame,
            auto: true,
            programs: [{
              id: "auto",
              name: "fixture-owner",
              origin: "auto",
              named: false,
              owner: "fixture-owner",
            }],
            members: { configqml: { program: "auto", by: "auto" } },
          });
        } else if (frame.t === "index.snapshot") {
          send({ ...frame, entries: [] });
        } else if (frame.t !== "index.patch") {
          const next = rewrite(frame);
          if (next === frame) browser.send(message);
          else if (next) send(next);
        }
      });
    });
    await page.goto(state.url);
    const label = programs(page).filter({ hasText: "fixture-owner" });
    await expect(label).toBeVisible();
    await expect(label.locator(".otk-auto-mark")).toHaveCount(0);
    const id = (await label.getAttribute("data-program"))!;
    await expect(members(page, id)).toHaveAttribute("data-project", source);
    await expect(project(page, clone)).toHaveAttribute(
      "data-project-parent",
      source,
    );
    await project(page, clone).getByRole("button", {
      name: /^Project menu for /,
    }).click();
    await expect(page.getByRole("menuitem", { name: "Move to program..." }))
      .toHaveCount(0);
    await page.keyboard.press("Escape");
    await label.locator(".otk-section-toggle").click();
    await expect(label.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "finished",
    );
    await expect(project(page, clone)).toHaveCount(0);
    await label.getByRole("button", { name: /Program menu for/ }).click();
    await page.getByRole("menuitem", { name: "Delete program..." }).click();
    const dialog = page.getByRole("dialog", {
      name: 'Delete program "fixture-owner"?',
    });
    await expect(dialog).toContainText(
      "This automatic program will not come back.",
    );
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(label).toBeVisible();
    for (const via of ["outside", "escape", "close"]) {
      await label.getByRole("button", { name: /Program menu for/ }).click();
      await page.getByRole("menuitem", { name: "Delete program..." }).click();
      await expect(dialog.getByRole("button", { name: "Cancel", exact: true }))
        .toBeFocused();
      if (via === "outside") await page.mouse.click(1, 1);
      else if (via === "escape") await page.keyboard.press("Escape");
      else {await dialog.getByRole("button", {
          name: 'Close Delete program "fixture-owner"?',
          exact: true,
        }).click();}
      await expect(dialog).toBeHidden();
      await expect(label).toBeVisible();
    }
  },
);
