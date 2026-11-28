// SPDX-License-Identifier: LGPL-3.0-only
import type { Page, WebSocketRoute } from "@playwright/test";
import type { ProjectOrderFrame, ServerFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";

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
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(String(payload)) as ServerFrame;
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
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(lamp).toHaveCount(0);
  await expect(programs(page).last()).toHaveAttribute("data-program", "none");
  await expect(row).toBeVisible();
  const rollup = await row.getAttribute("data-rollup");
  const geometry = await label.evaluate((el) => {
    const slot = el.querySelector(".otk-section-chevron")!;
    const icon = slot.querySelector("svg")!.getBoundingClientRect();
    const box = slot.getBoundingClientRect();
    const owner = document.getElementById(
      el.querySelector(".otk-section-toggle")!.getAttribute("aria-controls")!,
    )!;
    const lane = owner.querySelector(".otk-tree-junction")!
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
  await page.reload();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await state.product("layout.patch", { leftCollapsed: true });
  await expect(label).toHaveClass(/is-compact/);
  await expect(lamp).toHaveCount(1);
  await button.click();
  await expect(row).toBeVisible();
  await expect(label).toBeHidden();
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
    let release: (() => void) | undefined, hasRows = false;
    await page.routeWebSocket("**/ws", (browser: WebSocketRoute) => {
      const serving = browser.connectToServer();
      serving.onMessage((message) => {
        const frame = JSON.parse(String(message)) as ServerFrame;
        if (frame.t === "programs") release = () => browser.send(message);
        else {
          browser.send(message);
          if (frame.t === "inbox.snapshot") hasRows = true;
        }
      });
    });
    await page.reload();
    await expect.poll(() => !!release && hasRows).toBe(true);
    expect(await page.evaluate(read)).toEqual([]);
    release!();
    await expect.poll(() => page.evaluate(read)).toEqual(want);
    const trace = await page.evaluate(() =>
      (window as unknown as { programOrderTrace: string[][] }).programOrderTrace
    );
    expect(trace).toEqual([want]);
  },
);
