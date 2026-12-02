// SPDX-License-Identifier: LGPL-3.0-only
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  expect,
  type Locator,
  type Page,
  type WebSocketRoute,
} from "@playwright/test";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { finishState, TestState } from "../fixtures/test-state.ts";
import { Controller } from "../fixtures/protocol.ts";
import type { TestLease } from "../../support/fixture-control.ts";
import { crumbRow, subagents, taskCrumb } from "../pages/crumbs.ts";
import { promptBox } from "../support/prompt.ts";
import { registry, visualRun } from "./artifacts.ts";
import type { Rect } from "./regions.ts";
import { desktopScenes } from "./desktop.ts";

test.use({ profile: "contract-visual-canon" });
const parent = "tstv1-otk", child = "tstv1-canonical-child";
const fixedTime = 1_790_000_000_000;
const prompt = (page: Page) => page.locator(".otk-prompt:not([hidden] *)");
const picker = (page: Page) => prompt(page).locator(".otk-model-picker");
const toast = (page: Page) => page.locator('[data-note="server/local"]');
const transcript = (page: Page) =>
  page.getByRole("region", { name: "Transcript", exact: true });
const stop = (page: Page) =>
  prompt(page).getByRole("button").filter({
    has: page.locator(".otk-stop-icon"),
  });
const runningReply = (page: Page) =>
  page.locator('.otk-live-link[data-state="running"]');
const settings = (page: Page) =>
  page.getByRole("region", { name: "Settings", exact: true });

function renderer(chromium: string) {
  const os = Object.fromEntries(
    readFileSync("/etc/os-release", "utf8").split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line)).map((line) =>
        line.replaceAll('"', "").split(/=(.*)/s)
      ),
  );
  const fonts = Object.keys(registry.renderer).filter((k) =>
    k.startsWith("fonts-") || k === "libfreetype6"
  );
  const packages = execFileSync("dpkg-query", [
    "-W",
    "-f=${Version}\n",
    ...fonts,
  ], { encoding: "utf8" }).trim().split("\n");
  // dpkg-query emits matches in package-name order.
  return {
    chromium,
    platform: process.platform,
    arch: process.arch,
    os: `${os.ID}:${os.VERSION_ID}`,
    ...Object.fromEntries(fonts.sort().map((name, i) => [name, packages[i]])),
  };
}

/** Transition real welcomes as server-change does; no app reload/restart or DOM injection. */
async function buildTransition(page: Page) {
  let client: WebSocketRoute | undefined;
  let next = false;
  await page.routeWebSocket("**/api/ws", (socket) => {
    client = socket;
    const server = socket.connectToServer();
    server.onMessage((bytes) => {
      const frame = JSON.parse(bytes.toString());
      if (frame.t !== "welcome" || !next) return socket.send(bytes);
      frame.sidecar.build = "visual-canonical-update";
      socket.send(JSON.stringify(frame));
    });
    socket.onClose(() => void server.close());
    server.onClose(() => void socket.close());
  });
  return async () => {
    next = true;
    await client!.close();
  };
}

const action = (
  state: TestState,
  action: "hold" | "release" | "freeze" | "thaw",
) => state.controller.call("scenario", { lease: state.lease.lease, action });

async function settle(page: Page) {
  await page.mouse.move(0, 0);
  const missing = await page.evaluate(async () => {
    const faces = [
      ["IBM Plex Sans", 400],
      ["IBM Plex Sans", 500],
      ["IBM Plex Sans", 600],
      ["IBM Plex Mono", 400],
      ["IBM Plex Mono", 600],
    ];
    const absent = [];
    for (const [face, weight] of faces) {
      const loaded = await document.fonts.load(
        `${weight} 14px "${face}"`,
        "Studio Approval 0123",
      );
      if (!loaded.length || loaded.some((font) => font.status !== "loaded")) {
        absent.push(`${face}/${weight}`);
      }
    }
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    return absent;
  });
  expect(missing, "bundled font fallback").toEqual([]);
}

test(
  "visual.canonical",
  { tag: "@visual" },
  async ({ browser, context, isolatedState: state }, info) => {
    const run = await visualRun(info, renderer(browser.version()));
    for (const width of registry.widths) {
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "hold",
        target: "model-catalog",
      });
      await state.product("layout.patch", {
        leftCollapsed: width === 600,
        rightCollapsed: true,
        leftWidth: 248,
        rightWidth: 320,
        rightView: "sessions",
      });
      const context = await state.newContext(browser, {
        viewport: { width, height: registry.height },
        deviceScaleFactor: 1,
        locale: "en-US",
        timezoneId: "UTC",
        colorScheme: "dark",
        reducedMotion: "reduce",
      });
      let page = await context.newPage();
      await page.clock.setFixedTime(fixedTime);
      const update = await buildTransition(page);
      const regions = {
        "composer-toolbar": () => prompt(page).locator(".otk-prompt-actions"),
        "composer-input": () => prompt(page).locator(".otk-prompt-field"),
        "task-crumbs": () => crumbRow(page),
        "task-strip": () => page.locator(".otk-task-strip"),
        sidebar: () => page.locator(".otk-project-inbox"),
        "model-menu": () => picker(page).locator("[popover]:popover-open"),
        "sessions-panel": () => page.locator(".otk-right-panel"),
        "right-rail": () => page.locator(".otk-right-rail"),
        "update-toast": () => toast(page),
        "question-dock": () => page.locator(".otk-question-dock"),
        "settings-header": () => settings(page).locator(":scope > header"),
        "settings-rows": () =>
          settings(page).getByRole("region", { name: "Appearance settings" }),
      } satisfies Record<string, () => Locator>;
      type Region = keyof typeof regions;
      const chrome: Region[] = [
        "composer-toolbar",
        "composer-input",
        "task-crumbs",
        "sidebar",
        "right-rail",
      ];
      const shot = async (
        scene: string,
        ids: Region[],
        ready: () => Promise<void>,
      ) => {
        await test.step(`${scene}@${width}`, async () => {
          const start = performance.now();
          let failure: unknown;
          const bounds: Record<string, Rect> = {};
          try {
            await ready();
            await settle(page);
            const mapping = registry.frames[`${scene}@${width}`];
            if (mapping) {
              expect(Object.keys(mapping).sort()).toEqual(
                [...ids].sort(),
              );
            }
            for (const id of ids) {
              const target = regions[id]();
              await expect(target).toBeVisible();
              const box = (await target.boundingBox())!;
              expect(
                box.x < width && box.y < registry.height &&
                  box.x + box.width > 0 && box.y + box.height > 0,
              ).toBe(true);
              bounds[id] = [box.x, box.y, box.width, box.height];
            }
          } catch (error) {
            failure = error;
          }
          const bytes = await page.screenshot({
            animations: "disabled",
            caret: "hide",
            scale: "css",
          });
          await run.capture(
            scene,
            width,
            bytes,
            bounds,
            performance.now() - start,
            failure,
          );
        });
      };
      const open = async (id: string) => {
        await page.goto(`${state.url}/#/local/${id}`);
        await expect(transcript(page)).toHaveAttribute("aria-busy", "false");
        await expect(
          page.getByText(`Transcript for ${id.slice(6)}`, { exact: true }),
        ).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          "otk-dark",
        );
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-animations-off",
          "",
        );
      };
      try {
        // First app boot in each context witnesses the cold picker, without a
        // remembered choice from a prior scene. Restore its overlay before idle.
        await shot("model-picker", [
          "model-menu",
          "composer-toolbar",
          "task-crumbs",
          "sidebar",
          "right-rail",
        ], async () => {
          await open(parent);
          const shield = prompt(page).getByRole("button", {
            name: "Auto-approve",
            exact: true,
          });
          if (width === 1280) await expect(shield).toBeVisible();
          const folded = prompt(page).getByRole("button", {
            name: "Next message settings",
            exact: true,
          });
          if (await folded.count()) await page.keyboard.press("Control+'");
          else {await picker(page).getByRole("button", { name: /^Model:/ })
              .click();}
          await expect(picker(page).getByRole("option", { name: "Studio" }))
            .toHaveAttribute("aria-selected", "true");
          await expect(picker(page).getByRole("option", { name: "Sketch" }))
            .toBeEnabled();
          await expect(
            picker(page).getByText("Loading models...", { exact: true }),
          ).toHaveCount(0);
          await expect.poll(async () =>
            (await state.observe<{ demands: string[] }>()).demands
          ).toContain(state.directory);
        });
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.evaluate(() =>
          (document.activeElement as HTMLElement | null)?.blur()
        );
        await shot("composer-idle", chrome, async () => {
          await expect(runningReply(page)).toBeHidden();
          await expect(
            prompt(page).getByRole("button", { name: "Send", exact: true }),
          ).toBeVisible();
          await expect(promptBox(page)).toBeVisible();
        });
        await shot("composer-steer", chrome, async () => {
          await action(state, "hold");
          await expect(stop(page)).toBeVisible();
          await expect(runningReply(page)).toBeVisible();
          await promptBox(page).fill(
            "Keep the previous review and confirm the ordering.",
          );
          await expect(runningReply(page)).toBeVisible();
          await promptBox(page).blur();
        });
        await action(state, "release");
        await promptBox(page).fill("");
        await promptBox(page).blur();
        await expect(runningReply(page)).toBeHidden();
        await shot(
          "task-crumbs",
          [
            "task-crumbs",
            "task-strip",
            "sidebar",
            "right-rail",
            ...(width === 600 ? ["composer-toolbar" as const] : []),
          ],
          async () => {
            if (width === 600) {
              await state.product("layout.patch", {
                leftCollapsed: false,
                leftWidth: 200,
              });
            }
            await open(child);
            await expect(taskCrumb(page, child)).toHaveAttribute(
              "aria-current",
              "page",
            );
            await expect(taskCrumb(page, parent)).toBeAttached();
            if (width === 600) {
              await expect.poll(async () => {
                const crumb = taskCrumb(page, parent);
                const title = await crumb.locator(".otk-crumb-title")
                  .textContent();
                return title !== "Approve the visual regression workflow" ||
                  await crumbRow(page).locator(".otk-overflow-row.is-paged")
                      .count() > 0;
              }).toBe(true);
            }
          },
        );
        await shot(
          "sidebar",
          width === 600
            ? ["sidebar", "sessions-panel"]
            : ["sidebar", "sessions-panel", "task-strip"],
          async () => {
            await state.product("layout.patch", {
              leftCollapsed: width === 600,
              leftWidth: 248,
              rightCollapsed: false,
              rightView: "sessions",
            });
            await expect(
              page.getByRole("tab", { name: "Sessions", exact: true }),
            ).toHaveAttribute("aria-selected", "true");
            await expect(
              page.getByText("Approve the visual regression workflow", {
                exact: true,
              }).first(),
            ).toBeAttached();
            if (width === 600) {
              // Narrow-panel admission focuses Back automatically. The
              // canonical resting view must not catch its help mid-delay.
              const back = page.getByRole("button", {
                name: "Back to conversation",
              });
              await expect(back).toBeFocused();
              await back.blur();
              await expect(
                page.getByRole("tooltip").filter({
                  hasText: "Back to conversation",
                }),
              ).toBeHidden();
            }
          },
        );
        await state.product("layout.patch", { rightCollapsed: true });
        await expect(regions["sessions-panel"]()).toBeHidden();
        await shot(
          "question-dock",
          ["question-dock", "task-crumbs", "right-rail"],
          async () => {
            await action(state, "freeze");
            await expect(
              regions["question-dock"]().getByText(
                "Which result should we keep?",
              ),
            ).toBeVisible();
            await expect(
              regions["question-dock"]().getByText("Keep both", {
                exact: true,
              }),
            ).toBeVisible();
          },
        );
        await action(state, "thaw");
        await expect(regions["question-dock"]()).toBeHidden();
        await shot("toast-update", [
          "update-toast",
          "composer-toolbar",
          "sidebar",
          "right-rail",
        ], async () => {
          await open(parent);
          await update();
          await expect(toast(page)).toContainText("OTK was updated");
          await expect(toast(page)).toContainText("Drafts are kept");
          await expect(
            toast(page).getByRole("button", { name: "Reload", exact: true }),
          ).toBeVisible();
          await expect(
            toast(page).getByRole("button", { name: "Dismiss notification" }),
          ).toBeVisible();
          await expect(
            toast(page).locator(
              ".otk-server-check-screen, .otk-server-check-count, .otk-dot-rail",
            ),
          ).toHaveCount(0);
        });
        await shot("settings-rows", [
          "settings-header",
          "settings-rows",
          "sidebar",
          "right-rail",
        ], async () => {
          // Start without the reconnect, focus or history of the toast tab.
          // Seed the approved pose: child behind the parent, no forward entry.
          await page.close();
          page = await context.newPage();
          await page.clock.setFixedTime(fixedTime);
          await open(child);
          await open(parent);
          const history = page.getByRole("navigation", {
            name: "Session history",
          });
          await expect(history.getByRole("button", {
            name: /^Back to Confirm the composer layout in /,
          })).toBeEnabled();
          await expect(history.getByRole("button", {
            name: "No later session in this tab",
          })).toBeDisabled();
          await expect(page.locator(".otk-app")).toHaveAttribute(
            "data-left-collapsed",
            String(width === 600),
          );
          const entry = page.getByRole("button", {
            name: "Settings",
            exact: true,
          });
          await entry.click();
          await expect(settings(page)).toBeVisible();
          await entry.blur();
          await settings(page).locator(
            ":scope > .otk-scroll-frame > .otk-scroll",
          ).evaluate((node) => {
            node.scrollTop = 0;
          });
          await expect(settings(page).getByText("Appearance", { exact: true }))
            .toBeVisible();
        });

        // Run last in each viewport so the Open gesture cannot change a prior
        // scene's roster or session history.
        await shot("task-crumbs-opened", ["task-crumbs"], async () => {
          await page.close();
          await state.product("layout.patch", {
            leftCollapsed: width === 600,
            rightCollapsed: true,
          });
          page = await context.newPage();
          await page.clock.setFixedTime(fixedTime);
          await open(child);
          await taskCrumb(page, child).click();
          await expect(subagents(page)).toHaveAccessibleName(
            "Subagents: 1 opened",
          );
          await taskCrumb(page, parent).click();
          await expect(taskCrumb(page, parent)).toHaveAttribute(
            "aria-current",
            "page",
          );
          await expect(
            transcript(page).getByText("Transcript for otk", { exact: true }),
          ).toBeVisible();
          await expect(subagents(page)).toHaveAccessibleName(
            "Subagents: 1 opened",
          );
          await taskCrumb(page, parent).blur();
          await expect(page.locator(".otk-app")).toHaveAttribute(
            "data-left-collapsed",
            String(width === 600),
          );
        });
        await state.product("sessions.opened", {
          sessionID: child,
          opened: false,
        });
      } finally {
        await context.close();
      }
    }
    const controller = await new Controller("visual-desktop", "2.2.6").start(
      "contract-visual-desktop",
    );
    try {
      const lease = await controller.call<TestLease>("beginTest", {
        identity: info.testId,
      });
      const desktop = new TestState(controller, lease, context);
      try {
        await desktopScenes(browser, desktop, run, settle);
      } finally {
        await finishState(desktop, info);
      }
    } finally {
      await controller.stop();
    }
    await run.finish();
  },
);
