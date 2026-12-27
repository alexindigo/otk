// SPDX-License-Identifier: LGPL-3.0-only
import {
  expect,
  type Locator,
  type Page,
  type TestInfo,
  type WebSocketRoute,
} from "@playwright/test";
import { checksAnsweredQuestionInWorkLog } from "../../support/visual-answered-driver.ts";
import type { TestState } from "../fixtures/test-state.ts";
import { wire } from "../fixtures/wire.ts";
import { crumbRow, subagents, taskCrumb } from "../pages/crumbs.ts";
import { contextMenu, pick, rightClick } from "../pages/menus.ts";
import {
  compactionBoundary,
  expectCompactionBetween,
  scrollTranscript,
} from "../pages/transcript.ts";
import { expectPrompt, promptBox } from "../support/prompt.ts";
import { registry, type visualRun } from "./artifacts.ts";
import type { Rect } from "./regions.ts";
import { desktopScenes } from "./desktop.ts";
import { canonicalCta, ctaControl, openCtaScene } from "./cta-scenes.ts";
import { holdChoice } from "./hold-choice.ts";
import {
  hiddenRequest,
  hideRequest,
  measureButtonRegions,
  settle,
  surfaceRegion,
  test,
  viewConversation,
} from "./fixtures.ts";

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
const approvalShield = (page: Page) =>
  prompt(page).getByRole("button", { name: "Auto-approve", exact: true });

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
  target?: "question-answered-native" | "sidebar-run-clock",
) =>
  state.controller.call("scenario", {
    lease: state.lease.lease,
    action,
    target,
  });

function registerCanonicalFrame(key: string) {
  const [scene, width] = key.split("@");
  test(key, { tag: "@visual" }, async ({ browser, state, run }, info) => {
    await captureCanonical(scene, Number(width), state, run, info, async () => {
      const context = await state.newContext(browser, {
        viewport: { width: Number(width), height: registry.height },
        deviceScaleFactor: 1,
        locale: "en-US",
        timezoneId: "UTC",
        colorScheme: "dark",
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      await page.clock.setFixedTime(fixedTime);
      return page;
    });
  });
}

const completionFrames: string[] = [];
const ctaFrames: string[] = [];
for (const key of Object.keys(registry.frames)) {
  if (key.startsWith("completion-")) completionFrames.push(key);
  else if (
    desktopScenes.has(key.split("@")[0]) || key.startsWith("cta-save-project@")
  ) continue;
  else if (canonicalCta(key.split("@")[0])) ctaFrames.push(key);
  else registerCanonicalFrame(key);
}
test.describe("Completion menus", () => {
  test.use({ completion: true });
  for (const key of completionFrames) registerCanonicalFrame(key);
});
test.describe("Primary action surfaces", () => {
  test.use({ cta: true });
  for (const key of ctaFrames) registerCanonicalFrame(key);
});
test.describe("Native Project Settings", () => {
  test.use({ projectSettings: true });
  registerCanonicalFrame("cta-save-project@1280");
});

async function captureCanonical(
  scene: string,
  width: number,
  state: TestState,
  run: Awaited<ReturnType<typeof visualRun>>,
  info: TestInfo,
  newPage: () => Promise<Page>,
) {
  if (scene !== "cta-save-project") {
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: scene === "model-picker" ? "hold" : "release",
      target: "model-catalog",
    });
  } else {
    await state.product("prefs.set", { key: "theme", value: "otk-dark" });
    await state.product("prefs.set", { key: "animationsOff", value: true });
  }
  const narrowSidebar = scene === "sidebar-worktrees" ||
    scene === "sidebar-run-clock";
  await state.product("layout.patch", {
    leftCollapsed: width === 600 && scene !== "project-inactive-held" &&
      !narrowSidebar,
    rightCollapsed: true,
    leftWidth: narrowSidebar && width === 600 ? 200 : 248,
    rightWidth: 320,
    rightView: "sessions",
  });
  const page = await newPage();
  const view = viewConversation(page);
  const settingsBody = page.locator(".otk-settings-body");
  const regions = {
    "connect-dialog": () =>
      page.getByRole("dialog", { name: "Connect Visual provider" }),
    "add-project-dialog": () =>
      page.getByRole("dialog", { name: "Add project", exact: true }),
    "primary-cta": () => {
      if (!canonicalCta(scene)) throw new Error(`No CTA locator for ${scene}`);
      return ctaControl(page, scene);
    },
    "settings-scroll-content": () => settingsBody,
    "scrollbar-thumb": () =>
      (scene === "cta-save-project"
        ? page.getByRole("dialog", { name: /^Project settings:/ })
        : page.locator(".otk-scroll-frame:has(> .otk-settings-body)"))
        .locator(".otk-scroll-track-y:not([hidden]) > .otk-scroll-thumb"),
    "composer-toolbar": () => prompt(page).locator(".otk-prompt-actions"),
    "composer-input": () => prompt(page).locator(".otk-prompt-field"),
    "composer-frame": () => page.locator(".otk-composer:not([hidden])"),
    "completion-menu": () =>
      prompt(page).getByRole("listbox", {
        name: "Prompt completions",
      }),
    "task-crumbs": () => crumbRow(page),
    "task-strip": () => page.locator(".otk-task-strip"),
    sidebar: () => page.locator(".otk-project-inbox"),
    "inbox-brand": () => page.locator(".otk-inbox-identity"),
    "project-list": () => page.locator(".otk-inbox-scroll"),
    "model-menu": () => picker(page).locator("[popover]:popover-open"),
    "sessions-panel": () => page.locator(".otk-right-panel"),
    "right-rail": () => page.locator(".otk-right-rail"),
    "update-toast": () => toast(page),
    "question-dock": () => page.locator(".otk-question-dock"),
    "collapsed-takeover": () => hiddenRequest(page, "question"),
    "question-composer": () => page.locator(".otk-composer-slot"),
    transcript: () => transcript(page),
    "compaction-token-count": () =>
      transcript(page).locator(
        '[data-phase="done"] .otk-boundary-meta > :first-child',
      ),
    "reply-footer": () => transcript(page).locator(".otk-reply-end"),
    records: () =>
      transcript(page).locator("[data-background-interval]").last(),
    "settings-header": () => settings(page).locator(":scope > header"),
    "settings-rows": () =>
      settings(page).getByRole("region", { name: "Appearance settings" }),
    "display-dialog": () =>
      page.getByRole("dialog", { name: "Display preferences", exact: true }),
    "project-settings": () =>
      settings(page).getByRole("region", {
        name: "Project settings",
        exact: true,
      }),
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
    ids: Region[],
    ready: () => Promise<void>,
  ) => {
    await test.step("Capture and compare", async () => {
      const start = performance.now();
      let failure: unknown;
      const bounds: Record<string, Rect> = {};
      try {
        await ready();
        await settle(page);
        const mapping = registry.frames[`${scene}@${width}`];
        const measured: Region[] = mapping?.["compaction-token-count"]
          ? [...ids, "compaction-token-count"]
          : [...ids];
        for (
          const id of [
            "inbox-brand",
            "project-list",
            "task-strip",
            "task-crumbs",
            "right-rail",
          ] as const
        ) {
          if (mapping?.[id] && !measured.includes(id)) measured.push(id);
        }
        if (mapping) {
          expect(
            Object.keys(mapping).filter(surfaceRegion)
              .sort(),
          ).toEqual(
            [...measured].sort(),
          );
          const inlineCTA = (scene === "question-dock" ||
            scene === "question-composer-answer") && mapping["request-cta"];
          // The first rectangle follows the button; the other still covers
          // pixels painted by the previous composer-dock CTA.
          await measureButtonRegions(
            page,
            inlineCTA ? { ...mapping, "request-cta": [inlineCTA[0]] } : mapping,
            bounds,
          );
        }
        for (const id of measured) {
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
        info,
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
    await view(id, () => page.goto(`${state.url}/#/local/${id}`));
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
    if (id === parent && scene !== "model-picker") {
      await expect(picker(page).first()).toContainText("Studio AI");
    }
  };
  const openParent = async () => {
    await open(parent);
    const crumb = taskCrumb(page, parent);
    await crumb.click();
    await expect.poll(async () => {
      const { inbox } = await state.product("inbox.get", {});
      return Object.values(inbox.entities ?? {}).find((entity) =>
        entity.kind === "session" && entity.id === parent
      )?.opened;
    }).toBe(true);
    await crumb.blur();
  };
  const sidebarPose = async (showParent: boolean) => {
    await (showParent ? openParent() : open(parent));
    if (width === 600) {
      await state.product("layout.patch", {
        leftCollapsed: false,
        leftWidth: 200,
      });
    }
    await open(child);
  };
  const visitProject = () =>
    state.product("projects.visit", {
      directory: state.directory,
      active: true,
    });
  const projectRow = () =>
    regions.sidebar().locator(
      `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
    );
  const projectVisit = () => projectRow().locator(".otk-project-visit time");
  if (canonicalCta(scene)) {
    const registered = registry.frames[`${scene}@${width}`];
    const ids: Region[] = ["primary-cta"];
    if (registered["connect-dialog"]) ids.push("connect-dialog");
    if (registered["add-project-dialog"]) ids.push("add-project-dialog");
    if (registered["settings-scroll-content"]) {
      ids.push("settings-scroll-content");
    }
    if (registered["scrollbar-thumb"]) ids.push("scrollbar-thumb");
    if (registered.sidebar) ids.push("sidebar");
    if (registered["task-crumbs"]) ids.push("task-crumbs");
    if (registered["composer-frame"]) ids.push("composer-frame");
    return await shot(ids, () =>
      openCtaScene(
        page,
        state,
        scene,
        (markOpen) => markOpen ? openParent() : open(parent),
      ));
  }
  switch (scene) {
    case "display-dialog":
      return await shot(["display-dialog"], async () => {
        await open(parent);
        await rightClick(page, ".otk-project-chip-trigger");
        await pick(page, "Display preferences");
        const dialog = regions["display-dialog"]();
        await expect(contextMenu(page)).toBeHidden();
        await expect(dialog.getByRole("checkbox", { name: "Show cost" }))
          .toBeChecked();
        await page.mouse.move(0, registry.height - 1);
      });
    case "model-picker":
      return await shot([
        "model-menu",
        "composer-toolbar",
        "task-crumbs",
        "sidebar",
        "right-rail",
      ], async () => {
        await open(parent);
        if (width === 1280) await expect(approvalShield(page)).toBeVisible();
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
    case "composer-idle":
      return await shot(chrome, async () => {
        await open(parent);
        await expect(runningReply(page)).toBeHidden();
        await expect(
          prompt(page).getByRole("button", { name: "Send", exact: true }),
        ).toBeVisible();
        await expect(promptBox(page)).toBeVisible();
      });
    case "completion-mention":
    case "completion-slash":
      return await shot(["completion-menu"], async () => {
        await open(parent);
        const box = promptBox(page);
        const menu = regions["completion-menu"]();
        const options = menu.getByRole("option");
        if (scene === "completion-mention") {
          await box.fill("@");
          await expect(menu.getByRole("option", { name: "src/check-001.ts" }))
            .toBeVisible();
          await expect.poll(() => options.count()).toBeGreaterThan(8);
          // Wrap from the first row to the last with focus still in the editor.
          await box.press("ArrowUp");
          await expect(options.last()).toHaveAttribute("aria-selected", "true");
        } else {
          // Prove a native-shaped command reached the UI before taking the
          // unfiltered pose (the current cap can hide it in that pose).
          await box.fill("/check-release");
          await expect(menu.getByRole("option", { name: /^\/check-release / }))
            .toBeVisible();
          await box.fill("/");
          await expect.poll(() => options.count()).toBeGreaterThan(1);
          await expect(options.first()).toHaveAttribute(
            "aria-selected",
            "true",
          );
        }
        await expectPrompt(box, scene === "completion-mention" ? "@" : "/");
        await expect(box).toBeFocused();
      });
    case "composer-shield-held":
      return await shot(chrome, async () => {
        const expectHeld = await holdChoice(page, "permission.auto");
        if (width === 1280) await visitProject();
        await open(parent);
        if (width === 1280) await expect(projectVisit()).toHaveText("now");
        const shield = approvalShield(page);
        await expect(shield).toHaveAttribute("aria-pressed", "false");
        await shield.click();
        const menu = page.getByRole("menu", { name: "Session permissions" });
        await menu.getByText("Auto-accept", { exact: true }).click();
        await expectHeld().toEqual({ sessionID: parent, enabled: true });
        await expect(menu).toBeHidden();
        await shield.blur();
      });
    case "project-inactive-held":
      return await shot(["sidebar"], async () => {
        const held = await holdChoice(page, "projects.inactive");
        await visitProject();
        await open(parent);
        const row = projectRow();
        await expect(row).toHaveAttribute("data-rollup", "none");
        await expect(projectVisit()).toHaveText("now");
        await row.locator(".otk-project-menu > button").click();
        const item = page.getByRole("menuitem", {
          name: "Mark inactive",
          exact: true,
        });
        await item.click();
        await held().toEqual({ directory: state.directory, inactive: true });
        await page.keyboard.press("Escape");
        await page.evaluate(() =>
          (document.activeElement as HTMLElement)?.blur()
        );
      });
    case "sidebar-run-clock":
      return await shot(["sidebar"], async () => {
        await visitProject();
        await open(parent);
        await action(state, "hold", "sidebar-run-clock");
        // 2.273 / D79: capture a working row and its muted run clock.
        await expect(projectRow()).toHaveAttribute("data-rollup", "working");
        await expect(projectVisit()).toHaveAttribute("data-tone", "muted");
        await expect(projectVisit()).toBeVisible();
      });
    case "sidebar-worktrees":
      return await shot(["sidebar"], async () => {
        const worktrees = await state.controller.call<string[]>("scenario", {
          lease: state.lease.lease,
          action: "seed-visual-worktrees",
        });
        await state.product("layout.project", {
          sidecarId: "local",
          directory: state.directory,
          collapsed: true,
        });
        await open(parent);
        const sidebar = regions.sidebar();
        const disclosure = sidebar.getByRole("button", {
          name: /^Worktrees in /,
        });
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        await disclosure.click();
        await expect(disclosure).toHaveAttribute("aria-expanded", "true");
        await disclosure.blur();
        const rows = sidebar.locator(
          `.otk-project-row[data-project-parent=${
            JSON.stringify(state.directory)
          }]`,
        );
        await expect(rows).toHaveCount(3);
        for (const directory of worktrees) {
          await expect(rows.and(page.locator(
            `[data-project=${JSON.stringify(directory)}]`,
          ))).toBeVisible();
        }
      });
    case "settings-program-auto-held":
    case "settings-templates-held":
      return await shot(["project-settings", "settings-rows"], async () => {
        const auto = scene === "settings-program-auto-held";
        const held = await holdChoice(
          page,
          auto ? "programs.auto" : "projects.templates",
        );
        await open(parent);
        await page.getByRole("button", { name: "Settings", exact: true })
          .click();
        const region = regions["project-settings"]();
        await region.evaluate((node) =>
          node.scrollIntoView({ block: "center" })
        );
        if (auto) {
          const toggle = region.getByRole("switch", {
            name: "Auto group programs by owner",
          });
          await toggle.click();
          await held().toEqual({ value: true });
        } else {
          const templates = ["~/Review/{project}/"];
          await region.locator("textarea[name=templates]").fill(templates[0]);
          await region.getByRole("button", {
            name: "Save templates",
            exact: true,
          }).click();
          await held().toEqual({ templates });
        }
        await page.evaluate(() =>
          (document.activeElement as HTMLElement)?.blur()
        );
      });
    case "composer-steer":
      await shot(chrome, async () => {
        await open(parent);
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
      await expect(runningReply(page)).toBeHidden();
      return;
    case "composer-stop-held":
      return await shot(["composer-toolbar"], async () => {
        const held = await holdChoice(page, "session.abort");
        if (width === 1280) await visitProject();
        await open(parent);
        if (width === 1280) await expect(projectVisit()).toHaveText("now");
        await action(state, "hold");
        const button = stop(page);
        await expect(runningReply(page)).toBeVisible();
        await expect(button).toBeEnabled();
        await button.click();
        await held().toMatchObject({ sessionID: parent });
        await expect(button).toHaveAttribute("aria-busy", "true");
        await expect(runningReply(page)).toBeVisible();
        await button.blur();
        await page.mouse.move(0, registry.height - 1);
      });
    case "task-crumbs":
      return await shot(
        [
          "task-crumbs",
          "task-strip",
          "sidebar",
          "right-rail",
          ...(width === 600
            ? ["composer-toolbar" as const, "transcript" as const]
            : []),
        ],
        async () => {
          await sidebarPose(true);
          await expect(taskCrumb(page, child)).toHaveAttribute(
            "aria-current",
            "page",
          );
          await expect(taskCrumb(page, parent)).toBeAttached();
          if (width === 600) {
            await expect.poll(() =>
              crumbRow(page).locator("[data-crumb]").evaluateAll((nodes) =>
                new Set(
                    nodes.map((n) => Math.round(n.getBoundingClientRect().top)),
                  ).size > 1 ||
                nodes.some((n) => !!n.querySelector(".otk-trail-compact-title"))
              )
            ).toBe(true);
          }
        },
      );
    case "sidebar":
      return await shot(
        width === 600
          ? ["sidebar", "sessions-panel"]
          : ["sidebar", "sessions-panel", "task-strip", "task-crumbs"],
        async () => {
          await sidebarPose(width === 1280);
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
    case "question-dock":
    case "question-hidden":
    case "question-composer-answer":
    case "question-answered-native":
    case "question-answered": {
      const hidden = scene === "question-hidden";
      const native = scene === "question-answered-native";
      const answered = native || scene === "question-answered";
      const frames = scene === "question-answered"
        ? await wire(page)
        : undefined;
      const dock = regions["question-dock"]();
      const reopen = regions["collapsed-takeover"]();
      const pose: Region[] = hidden
        ? [
          ...chrome,
          "collapsed-takeover",
          ...(width === 600 ? ["transcript" as const] : []),
        ]
        : scene === "question-composer-answer"
        ? ["question-composer", "transcript"]
        : answered
        ? ["transcript"]
        : ["question-dock", "transcript", "task-crumbs", "right-rail"];
      await shot(
        pose,
        async () => {
          await openParent();
          await open(child);
          await expect(regions["sessions-panel"]()).toBeHidden();
          if (scene !== "question-dock") {
            await page.getByRole("button", {
              name: "Join the conversation",
              exact: true,
            }).click();
            await expect(promptBox(page)).toBeVisible();
          }
          await action(
            state,
            "freeze",
            native ? "question-answered-native" : undefined,
          );
          await expect(
            dock.getByText("Which result should we keep?"),
          ).toBeVisible();
          await expect(
            dock.getByText("Keep both", { exact: true }),
          ).toBeVisible();
          if (hidden) await hideRequest(dock, reopen, "question");
          if (scene === "question-composer-answer") {
            await expect(dock.getByRole("textbox", { name: "Custom answer" }))
              .toHaveAttribute("placeholder", "Type your own answer");
            await expect(promptBox(page)).toBeEditable();
          }
          if (answered) {
            const beforeAnswer = frames?.sent.length ?? 0;
            await dock.getByRole("button", { name: /^Keep both/ }).click();
            await dock.getByRole("button", { name: "Send answer", exact: true })
              .click();
            await expect(dock).toBeHidden();
            if (frames) {
              // The dock can hide before the answer's independent visit commits.
              await expect.poll(function committedProjectVisit() {
                const visit = frames.sent.slice(beforeAnswer).find((
                  { frame },
                ) =>
                  frame.method === "projects.visit" &&
                  frame.params?.directory === state.directory &&
                  frame.params.active === true
                )?.frame.ref?.key;
                return visit &&
                  frames.received.find((frame) =>
                    frame.t === "request.result" && frame.ref?.key === visit
                  )?.outcome;
              }).toMatchObject({
                ok: true,
                result: {
                  directory: state.directory,
                  lastVisit: expect.any(Number),
                },
              });
            }
            // This scene covers the retained transcript. The inbox fixture
            // serves message snapshots, not clocked transcript updates.
            await view(child, () => page.reload());
            const reply = transcript(page);
            const proseText = "I will retain the full record.";
            const prose = reply.getByText(proseText, { exact: true });
            await expect(prose).toBeVisible();
            const answer = reply.getByRole("group", {
              name: "Question record",
            });
            const continuation = reply.getByRole("article").filter({
              has: page.getByText(proseText, { exact: true }),
            });
            const questionArticle = reply.getByRole("article", {
              name: /^(?:Question|Which result should we keep\?)$/,
            });
            const work = reply.getByRole("button", { name: /^Work log:/ });
            await expect(answer.or(work).filter({ visible: true }).first())
              .toBeVisible();
            if (!native) {
              // This fixture retains the tool call and prose in one message.
              await expect(continuation.getByRole("group", {
                name: "Question record",
              })).toBeVisible();
              await expect(answer.locator(".otk-question-exchange"))
                .toBeInViewport();
            }
            const hasAnswer = await answer.isVisible();
            if (hasAnswer) {
              const question = native ? questionArticle : continuation;
              await expect(
                question.getByText("Which result should we keep?", {
                  exact: true,
                }),
              ).toBeVisible();
              await expect(
                answer.locator(".otk-question-exchange .otk-user-bubble"),
              )
                .toHaveText("Keep both");
              await expect(
                answer.getByRole("img", { name: "Question", exact: true }),
              )
                .toBeVisible();
              await expect(continuation).toHaveCount(1);
              if (native) {
                await expect(continuation.and(question)).toHaveCount(0);
              } else {
                await expect(answer.locator(".otk-question-exchange-reply"))
                  .toHaveCSS("justify-self", "end");
              }
            }
            if (
              checksAnsweredQuestionInWorkLog(
                native,
                await questionArticle.isVisible(),
              )
            ) {
              await work.click();
              const panel = regions["sessions-panel"]();
              await panel.getByRole("button", {
                name: /^Ask(?: |$)/,
                expanded: false,
              }).click();
              await expect(panel.getByText("Which result should we keep?", {
                exact: true,
              })).toBeVisible();
              await expect(panel.getByText("Keep both", { exact: true }))
                .toBeVisible();
              // On narrow screens Work log covers the conversation. Keep the
              // screenshot on the transcript surface that D111 will change.
              await page.getByRole("button", {
                name: width === 600
                  ? "Back to conversation"
                  : "Collapse right panel",
                exact: true,
              }).click();
              await expect(regions["sessions-panel"]()).toBeHidden();
            }
            await expect(prose).toBeInViewport();
            await page.evaluate(() =>
              (document.activeElement as HTMLElement)?.blur()
            );
          }
        },
      );
      await action(state, "thaw");
      await expect(hidden ? reopen : dock).toBeHidden();
      return;
    }
    case "transcript-compaction":
      return await shot(["transcript"], async () => {
        await state.controller.call("scenario", {
          lease: state.lease.lease,
          action: "seed-visual-compaction",
        });
        await openParent();
        await open(child);
        await page.getByRole("button", {
          name: "Join the conversation",
          exact: true,
        }).click();
        await expect(promptBox(page)).toBeVisible();
        const reply = transcript(page);
        const before = "I reviewed the release checklist.";
        const after = "What should we keep for the handoff?";
        await expectCompactionBetween(state, page, before, after);
        const firstPrompt = reply.getByText("Transcript for canonical-child", {
          exact: true,
        });
        await expect(firstPrompt).toBeInViewport();
        const row = reply.locator(compactionBoundary(state).selector);
        const plate = row.getByRole("button", {
          name: "Context compacted",
          exact: true,
        });
        const summary = row.getByText(
          "The checklist passed. Keep the rollback notes.",
          { exact: true },
        );
        await expect(plate).toHaveAttribute("aria-expanded", "false");
        await expect(summary).toBeHidden();
        await plate.click();
        await expect(plate).toHaveAttribute("aria-expanded", "true");
        await plate.blur();
        await scrollTranscript(page, true);
        // The expanded summary uses more than the narrow viewport; frame the
        // preceding reply, boundary and newest turn at the tail.
        for (
          const text of [
            before,
            after,
            "Keep the checklist and rollback notes.",
          ]
        ) {
          await expect(reply.getByText(text, { exact: true })).toBeInViewport();
        }
        await expect(plate).toBeInViewport();
        await expect(summary).toBeInViewport();
      });
    case "recovered-retry":
      return await shot(
        [
          "reply-footer",
          "records",
          ...(width === 600 ? ["transcript" as const] : []),
        ],
        async () => {
          await state.controller.call("scenario", {
            lease: state.lease.lease,
            sessionID: child,
            action: "succeed",
          });
          await openParent();
          await open(child);
          const project = projectRow();
          await expect(project).toHaveAttribute("data-source", "tracked");
          await expect(project).toBeVisible();
          if (width === 1280) {
            const visit = projectVisit();
            await expect(visit).toHaveText("now");
            await expect(visit).toBeVisible();
          }
          const reply = transcript(page);
          await expect(reply.getByText("The release checklist is ready.", {
            exact: true,
          })).toBeInViewport();
          await expect(regions["reply-footer"]()).toBeInViewport();
          await expect(regions.records()).toBeInViewport();
        },
      );
    case "run-failed":
      return await shot(
        ["reply-footer", ...(width === 600 ? ["transcript" as const] : [])],
        async () => {
          if (width === 1280) await visitProject();
          await openParent();
          await state.controller.call("scenario", {
            lease: state.lease.lease,
            sessionID: child,
            action: "fail",
          });
          await open(child);
          if (width === 1280) await expect(projectVisit()).toHaveText("now");
          const reply = transcript(page);
          await expect(
            reply.getByText("I started checking the release bundle.", {
              exact: true,
            }),
          ).toBeInViewport();
          await expect(
            reply.getByText("The provider refused the release check.", {
              exact: false,
            }).filter({ visible: true }).first(),
          ).toBeInViewport();
        },
      );
    case "toast-update":
      return await shot([
        "task-crumbs",
        "update-toast",
        "composer-toolbar",
        "composer-frame",
        "sidebar",
        "right-rail",
      ], async () => {
        const update = await buildTransition(page);
        await open(parent);
        await open(child);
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
    case "settings-rows":
      return await shot([
        "settings-header",
        "settings-rows",
        "sidebar",
        "right-rail",
      ], async () => {
        // Start without the reconnect, focus or history of the toast tab.
        // Seed the approved pose: child behind the parent, no forward entry.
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

    case "task-crumbs-opened":
      await shot(["task-crumbs", "composer-frame"], async () => {
        await openParent();
        await open(child);
        await taskCrumb(page, child).click();
        await expect(subagents(page)).toHaveAccessibleName(
          "Subagents: 1 opened",
        );
        await view(parent, () => taskCrumb(page, parent).click());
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
      return;
    default:
      throw new Error(`No canonical scene implementation for ${scene}`);
  }
}
