// SPDX-License-Identifier: LGPL-3.0-only
import { readFile } from "node:fs/promises";
import {
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
  type TestInfo,
} from "@playwright/test";
import type { TestState } from "../fixtures/test-state.ts";
import { promptBox } from "../support/prompt.ts";
import {
  text as terminalText,
  viewport as terminalViewport,
} from "../pages/terminal.ts";
import { type Rect, withRegisteredChrome } from "./regions.ts";
import { registry, type visualRun } from "./artifacts.ts";
import {
  hiddenRequest,
  hideRequest,
  measureButtonRegions,
  surfaceRegion,
  viewConversation,
} from "./fixtures.ts";
import { holdChoice } from "./hold-choice.ts";
import {
  VISUAL_DISCOVERED,
  VISUAL_REVIEW,
} from "../../support/visual-canon-ids.ts";
const reviewImage = new URL(
  "../../support/visual-canon-review.png",
  import.meta.url,
);
const VISUAL_TIME = 1_790_000_000_000;

export const desktopScenes = new Set([
  "composer-model",
  "composer-agent",
  "composer-variant",
  "composer-draft",
  "transcript-reply",
  "terminal-dock",
  "panel-sessions",
  "panel-timeline",
  "panel-work-collapsed",
  "panel-work-expanded",
  "panel-images-yours",
  "panel-images-agent",
  "image-dialog",
  "permission-dock",
  "permission-hidden",
  "panel-activity",
  "transcript-running",
  "transcript-error",
  "settings-programs",
  "settings-execution",
  "cta-save-execution",
  "settings-program-execution-held",
  "settings-template-changes",
  "settings-project-execution-held",
  "form-dock",
  "discovered-working",
]);

export async function desktopScene(
  scene: string,
  width: number,
  browser: Browser,
  state: TestState,
  run: Awaited<ReturnType<typeof visualRun>>,
  settle: (page: Page) => Promise<void>,
  info: TestInfo,
) {
  const act = (
    action:
      | "hold"
      | "release"
      | "freeze"
      | "thaw"
      | "succeed"
      | "fail"
      | "seed-visual-discovered"
      | "template-changed"
      | "disconnect"
      | "stop",
    sessionID = VISUAL_REVIEW,
  ) =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      action,
      sessionID,
    });
  await act("hold");
  const collapsedLayout = () =>
    state.product("layout.patch", {
      leftWidth: 248,
      rightWidth: 320,
      leftCollapsed: width === 600 &&
        (scene === "permission-hidden" || scene === "discovered-working" ||
          scene.endsWith("-execution-held") ||
          scene === "settings-template-changes"),
      rightCollapsed: true,
      rightView: "sessions",
    });
  await collapsedLayout();
  const context = await state.newContext(browser, {
    viewport: { width, height: registry.height },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(VISUAL_TIME);
  const view = viewConversation(page);
  const openReview = async () => {
    await view(
      VISUAL_REVIEW,
      () => page.goto(`${state.url}/#/local/${VISUAL_REVIEW}`),
    );
    await expect(reviewTranscript()).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-dark",
    );
  };
  const shot = async (
    regions: Record<string, Locator>,
    ready: () => Promise<void>,
  ) => {
    const registered = registry.frames[`${scene}@${width}`];
    const tokenReads = {
      "header-token-count": () =>
        page.locator(".otk-context-meter > span:first-child"),
      "reply-token-count": () => reviewUsage().locator(".otk-turn-usage-full"),
    };
    for (const id of Object.keys(tokenReads) as (keyof typeof tokenReads)[]) {
      if (registered[id]) regions[id] = tokenReads[id]();
    }
    const measured = withRegisteredChrome(registered, regions, {
      "inbox-brand": () => page.locator(".otk-inbox-identity"),
      "project-list": () => page.locator(".otk-inbox-scroll"),
      "task-strip": () => page.locator(".otk-task-strip"),
      "task-crumbs": () => crumbs,
      "right-rail": () => page.locator(".otk-right-rail"),
    });
    await test.step("Capture and compare", async () => {
      const start = performance.now();
      const bounds: Record<string, Rect> = {};
      let failure: unknown;
      try {
        await ready();
        await settle(page);
        await expect(page.locator(".is-scrolling")).toHaveCount(0);
        expect(
          Object.keys(registered).filter(surfaceRegion)
            .sort(),
        )
          .toEqual(Object.keys(measured).sort());
        await measureButtonRegions(page, registered, bounds);
        for (const [id, locator] of Object.entries(measured)) {
          await expect(locator).toBeInViewport();
          const { x, y, width, height } = (await locator.boundingBox())!;
          bounds[id] = [x, y, width, height];
        }
      } catch (error) {
        failure = error;
      }
      await run.capture(
        info,
        scene,
        width,
        await page.screenshot({
          animations: "disabled",
          caret: "hide",
          scale: "css",
        }),
        bounds,
        performance.now() - start,
        failure,
      );
    });
  };
  const button = (name: string | RegExp) =>
    page.getByRole("button", { name, exact: typeof name === "string" });
  const tab = (name: string | RegExp) =>
    page.getByRole("tab", { name, exact: typeof name === "string" });
  const reviewTranscript = () =>
    page.getByRole("region", { name: "Transcript", exact: true });
  const transcript = reviewTranscript();
  const reviewUsage = () =>
    reviewTranscript().getByRole("button", {
      name: /Turn usage: 1 model call.*42\.4K tokens.*\$0\.17/,
    });
  const sidebar = page.getByRole("complementary", {
    name: "Projects",
    exact: true,
  });
  const crumbs = page.locator(".otk-task-crumbs");
  const toolbar = page.locator(
    ".otk-prompt:not([hidden] *) .otk-prompt-actions",
  );
  const input = page.locator(".otk-prompt:not([hidden] *) .otk-prompt-field");
  const composer = page.locator(".otk-composer:not([hidden])");
  const meter = page.getByRole("meter", { name: "Context window used" });
  const panel = page.locator(".otk-right-panel");
  const panelCrumbs = { "right-panel": panel, "task-crumbs": crumbs };
  const opened = page.locator(
    ".otk-list-picker[popover]:popover-open, .otk-picker-panel[popover]:popover-open, .otk-prompt [popover]:popover-open",
  ).first();
  const blur = async () => {
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur()
    );
  };
  const imageReady = async (scope: Locator, name: string) => {
    const tile = scope.getByRole("button", {
      name: `Open image: ${name}`,
      exact: true,
    });
    await expect(tile).toBeVisible();
    await expect.poll(() =>
      tile.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)
    ).toBe(512);
    return tile;
  };
  const openWithCatalog = async () => {
    await act("release");
    await openReview();
    await expect(meter).toHaveAttribute(
      "aria-valuetext",
      "42,446 of 128,000 tokens",
    );
  };
  const panelTab = async (name: string) => {
    await tab(name).click();
    await expect(tab(name)).toHaveAttribute("aria-selected", "true");
    await blur();
  };
  const openPanel = async () => {
    await openWithCatalog();
    await draft();
    if (!await panel.isVisible()) await button("Open right panel").click();
  };
  const selectAgentImages = async () => {
    await openPanel();
    await panelTab("Images");
    await button("Agent images").click();
    await expect(button("Agent images")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await imageReady(panel, "panel-review.png");
    await blur();
  };
  const showWork = async () => {
    await openWithCatalog();
    await draft();
    await transcript.getByRole("button", { name: /^Work log:/ }).click();
  };
  const draft = async () => {
    await promptBox(page).fill(
      "Keep this panel mockup with the release notes.",
    );
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 3500 }),
      button("Attach files").click(),
    ]);
    await chooser.setFiles({
      name: "release-mockup.png",
      mimeType: "image/png",
      buffer: await readFile(reviewImage),
    });
    await expect(input.getByText("Image 1", { exact: true })).toBeVisible();
    await expect(button("Send")).toBeEnabled();
    await expect(button(/^Model: OpenAI GPT-6\.1 Sol/)).toBeVisible();
    await expect(meter).toBeVisible();
    await blur();
  };
  const reviewReply = transcript.locator('[data-message="review-running"]');
  const reviewProgress = reviewReply.getByRole("status", {
    name: "Response in progress",
    exact: true,
  });
  const waitForSettledReview = async () => {
    // Check the reply itself first so an empty transcript cannot count as idle.
    await expect(reviewReply).toBeVisible();
    await expect(reviewProgress).toHaveCount(0);
  };
  const failedReview = async () => {
    await act("release");
    await act("succeed");
    await openReview();
    await expect(reviewProgress).toBeVisible();
    await act("fail");
    await waitForSettledReview();
  };
  switch (scene) {
    case "discovered-working": {
      const strip = page.getByRole("tablist", {
        name: "Tasks and discovered sessions",
      });
      return await shot({ "task-strip": strip }, async () => {
        await act("hold", VISUAL_DISCOVERED);
        await openWithCatalog();
        await expect(strip.getByRole("tab", { name: "Release review" }))
          .toHaveAttribute("aria-selected", "true");
        const discovered = strip.getByRole("tab", { name: "Discovered 1" });
        await expect(discovered).toBeInViewport();
        await expect(discovered.locator(".otk-status-light")).toHaveAttribute(
          "data-state",
          "working",
        );
      });
    }
    case "composer-model": {
      const model = button(/^Model:/);
      const heldCatalog = async () => {
        await expect(
          transcript.getByText("Check the release checklist", { exact: false }),
        ).toBeVisible();
        // A real first click must open the chooser even before the catalog is published.
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser", { timeout: 3500 }),
          button("Attach files").click(),
        ]);
        await chooser.setFiles([]);
        await expect(button("Open terminal")).toBeVisible();
        await expect(button("Send")).toBeVisible();
        await model.click();
        await expect(page.getByText("Loading models...", { exact: true }))
          .toBeVisible();
        await expect.poll(async () =>
          (await state.observe<{ demands: string[] }>()).demands
        ).toContain(state.directory);
      };
      return await shot({
        "composer-toolbar": toolbar,
        "model-menu": opened,
        "task-crumbs": crumbs,
      }, async () => {
        await openReview();
        await heldCatalog();
        // Issue 2.214: retain the historical held-catalog witness.
        if (process.env.OTK_VISUAL_HELD_REPLAY === "1") {
          await test.step("composer-catalog-pending@1280", async () => {
            await settle(page);
            await page.screenshot({
              path: info.outputPath("composer-catalog-pending.png"),
              animations: "disabled",
              caret: "hide",
            });
            await expect(
              meter,
              "Context bar must stay visible while the catalog is held",
            ).toBeVisible();
          });
        }
        await act("release");
        await expect(page.getByRole("option", { name: "GPT-6.1 Sol" }))
          .toHaveAttribute("aria-selected", "true");
        await expect(page.getByRole("option", { name: "Claude Opus" }))
          .toBeEnabled();
        await expect(page.getByText("Loading models...", { exact: true }))
          .toHaveCount(0);
        await expect(meter).toHaveAttribute(
          "aria-valuetext",
          "42,446 of 128,000 tokens",
        );
      });
    }
    case "composer-agent":
      return await shot({
        "composer-toolbar": toolbar,
        "agent-menu": opened,
        "task-crumbs": crumbs,
      }, async () => {
        await openWithCatalog();
        await button(/^Agent: Build/).click();
        await expect(page.getByRole("option", { name: /^Plan/ })).toBeEnabled();
        await expect(page.getByRole("option", { name: /^Review/ }))
          .toBeEnabled();
      });
    case "composer-variant":
      return await shot({
        "composer-toolbar": toolbar,
        "variant-menu": opened,
        "task-crumbs": crumbs,
      }, async () => {
        await openWithCatalog();
        await button(/^Variant: High/).click();
        await expect(page.getByRole("option", { name: "Medium", exact: true }))
          .toBeEnabled();
        await expect(page.getByRole("option", { name: "High", exact: true }))
          .toHaveAttribute("aria-selected", "true");
      });
    case "composer-draft":
      return await shot({
        "composer-toolbar": toolbar,
        "composer-input": input,
        "task-crumbs": crumbs,
      }, async () => {
        await openWithCatalog();
        await draft();
      });
    case "transcript-reply":
      return await shot({
        transcript,
        "task-crumbs": crumbs,
        "composer-toolbar": toolbar,
        "composer-input": input,
        sidebar,
      }, async () => {
        await openWithCatalog();
        await draft();
        await expect(
          transcript.getByText("The panels match the mockup.", {
            exact: false,
          }),
        ).toBeVisible();
        await expect(transcript.getByRole("button", { name: /^Work log:/ }))
          .toBeVisible();
        await expect(
          transcript.getByRole("button", { name: "Copy reply", exact: true }),
        ).toBeVisible();
        await expect(reviewUsage()).toBeVisible();
        await expect(transcript.getByText("panel-mockup.png", { exact: false }))
          .toBeVisible();
        await expect(sidebar.getByText("Release engineering", { exact: true }))
          .toBeVisible();
        await expect(tab(/\bDiscovered 1$/)).toBeVisible();
        await expect(sidebar.getByRole("img", { name: "Working", exact: true }))
          .toBeVisible();
      });
    case "terminal-dock": {
      await shot({
        "task-crumbs": crumbs,
        "terminal-dock": page.getByRole("region", {
          name: "Terminal",
          exact: true,
        }),
        "composer-toolbar": toolbar,
        "composer-input": input,
      }, async () => {
        await openWithCatalog();
        await draft();
        await button("Open terminal").click();
        const viewport = terminalViewport(page);
        await expect(viewport).toBeVisible();
        await expect.poll(() => terminalText(page)).not.toBe("Terminal output");
        await viewport.click();
        // Clear startup output and set a stable title and prompt with shell
        // builtins only. A foreground child enters real dependency tracking.
        await page.keyboard.type(
          "unset PROMPT_COMMAND; PS1='review$ '; builtin printf '\\033[H\\033[2J\\033[3J\\033]2;Release checks\\007PASS  Release checks\\nPASS  Panel navigation\\n'",
        );
        await page.keyboard.press("Enter");
        await expect.poll(() => terminalText(page)).toContain(
          "PASS  Panel navigation\nreview$",
        );
        await expect(
          page.getByRole("tablist", { name: "Terminals" }).getByText(
            "Release checks",
            { exact: true },
          ),
        ).toBeVisible();
        await blur();
        expect(
          await page.getByRole("img", { name: /^Running in terminal/ }).count(),
          "The canonical terminal must not publish a foreground dependency",
        ).toBe(0);
      });
      const terminal = page.getByRole("region", {
        name: "Terminal",
        exact: true,
      });
      await terminal.getByRole("button", { name: "Hide terminal", exact: true })
        .click();
      await expect(terminal).toBeHidden();
      for (
        const terminal of await state.product("terminal.list", {
          sessionID: VISUAL_REVIEW,
        })
      ) {
        await state.product("terminal.close", {
          sessionID: VISUAL_REVIEW,
          terminalID: terminal.id,
        });
      }
      return;
    }
    case "panel-sessions":
      return await shot(panelCrumbs, async () => {
        await openPanel();
        const sessions = panel.getByRole("navigation", {
          name: "Project sessions",
          exact: true,
        });
        const tree = sessions.getByRole("list", {
          name: "Task groups and sessions",
          exact: true,
        });
        await expect(tree.getByText("Release review", { exact: true }))
          .toBeVisible();
        await expect(
          tree.getByText("Review release evidence", { exact: true }),
        )
          .toBeVisible();
        // Task rows can paint while the list is loading, and a row's title
        // can still be a placeholder while its session facts arrive.
        await expect(tree.getByRole("button", {
          name: /^Confirm the composer layout(?:,|$)/,
        })).toBeVisible();
        await expect(tree.getByRole("button", {
          name: /^Check the nightly build(?:,|$)/,
        })).toBeVisible();
        // The panel's aria-busy also includes background summary indexing.
        await expect(
          sessions.locator(".otk-session-loading-slot").getByRole("status"),
        ).toHaveCount(0);
        await blur();
      });
    case "panel-timeline":
      return await shot(panelCrumbs, async () => {
        await openPanel();
        await panelTab("Timeline");
        await expect(
          panel.getByText("Check the release checklist", { exact: false }),
        ).toBeVisible();
      });
    case "panel-work-collapsed":
      return await shot(panelCrumbs, async () => {
        await showWork();
        await expect(panel.locator('[data-tool="bash"]')).toBeVisible();
        await expect(
          panel.getByText("PASS  Panel navigation", { exact: false }),
        )
          .toBeHidden();
        await blur();
      });
    case "panel-work-expanded":
      return await shot(panelCrumbs, async () => {
        await showWork();
        await panel.locator('[data-tool="bash"]').getByRole("button", {
          expanded: false,
        }).click();
        await expect(
          panel.getByText("PASS  Panel navigation", { exact: false }),
        )
          .toBeVisible();
        await blur();
      });
    case "panel-images-yours":
      return await shot(panelCrumbs, async () => {
        await openPanel();
        await panelTab("Images");
        await expect(button("Your images")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await imageReady(panel, "panel-mockup.png");
      });
    case "panel-images-agent":
      return await shot(panelCrumbs, selectAgentImages);
    case "image-dialog": {
      const imageDialog = page.getByRole("dialog");
      return await shot({
        "task-crumbs": crumbs,
        "image-dialog": imageDialog,
        "right-panel": panel,
      }, async () => {
        await selectAgentImages();
        await (await imageReady(panel, "panel-review.png")).click();
        const original = imageDialog.getByRole("img", {
          name: "panel-review.png",
        });
        await expect(original).toBeVisible();
        await expect.poll(() =>
          original.evaluate((img: HTMLImageElement) => img.naturalWidth)
        ).toBe(512);
      });
    }
    case "permission-dock":
    case "permission-hidden": {
      const hidden = scene === "permission-hidden";
      const dock = page.locator(".otk-permission-dock");
      const reopen = hiddenRequest(page, "permission");
      await shot(
        hidden
          ? {
            "task-crumbs": crumbs,
            "composer-toolbar": toolbar,
            "composer-input": input,
            "collapsed-takeover": reopen,
            sidebar,
            "right-rail": page.locator(".otk-right-rail"),
          }
          : { "task-crumbs": crumbs, "permission-dock": dock },
        async () => {
          if (hidden) await act("seed-visual-discovered");
          await act("release");
          await act("freeze");
          await openReview();
          await expect(button("Allow once")).toBeVisible();
          await expect(
            page.getByText("deno task check:release", { exact: true }).first(),
          ).toBeVisible();
          if (hidden) {
            await hideRequest(dock, reopen, "permission");
            await expect(tab(/\bDiscovered 2$/)).toBeVisible();
          }
          await blur();
        },
      );
      await act("stop");
      await expect(hidden ? reopen : button("Allow once")).toBeHidden();
      return;
    }
    case "panel-activity": {
      return await shot(panelCrumbs, async () => {
        await act("release");
        await openReview();
        if (!await panel.isVisible()) {
          await button("Open right panel").click();
        }
        await panelTab("Activity");
        await expect(
          panel.getByText("deno task check:release", { exact: false })
            .first(),
        ).toBeVisible();
      });
    }
    case "transcript-running":
      return await shot(
        {
          "task-crumbs": crumbs,
          transcript: reviewTranscript(),
          "composer-toolbar": toolbar,
          "composer-frame": composer,
        },
        async () => {
          await act("release");
          await act("succeed");
          await openReview();
          const transcript = reviewTranscript();
          await expect(transcript.locator(".otk-response-progress"))
            .toBeVisible();
          await view(VISUAL_REVIEW, () => page.reload());
          await expect(
            transcript.getByText("I am checking the latest report bundle."),
          ).toBeVisible();
          await expect(transcript.locator(".otk-response-progress"))
            .toBeVisible();
        },
      );
    case "transcript-error":
      return await shot(
        {
          "task-crumbs": crumbs,
          transcript: reviewTranscript(),
          "reply-footer": transcript.locator(".otk-reply-end").last(),
          "composer-frame": composer,
        },
        async () => {
          await failedReview();
          await page.reload();
          await waitForSettledReview();
        },
      );
    case "settings-programs": {
      const settings = page.getByRole("region", {
        name: "Settings",
        exact: true,
      });
      return await shot({ "settings-body": settings }, async () => {
        await failedReview();
        await button("Settings").click();
        const programs = settings.getByRole("table", {
          name: "Programs",
          exact: true,
        });
        const section = settings.getByRole("region", {
          name: "Programs",
          exact: true,
        });
        await expect(
          programs.getByRole("rowheader", { name: /Release engineering/i }),
        ).toBeAttached();
        await section.evaluate((region) =>
          region.scrollIntoView({ block: "start" })
        );
        await expect(section).toBeInViewport();
        await blur();
      });
    }
    case "settings-program-execution-held": {
      const programs = page.getByRole("region", {
        name: "Programs",
        exact: true,
      });
      const row = programs.getByRole("row").filter({
        has: page.getByRole("rowheader", {
          name: "Release engineering",
          exact: true,
        }),
      });
      const appearance = page.getByRole("region", {
        name: "Appearance settings",
      });
      return await shot(
        { "program-execution": row, "settings-rows": appearance },
        async () => {
          const held = await holdChoice(page, "execution.set");
          await failedReview();
          await act("disconnect");
          await button("Settings").click();
          const picker = row.getByRole("button", {
            name: /New sessions run on/,
          });
          await expect(picker).toContainText("Container: Code review (Debian)");
          await picker.click();
          await page.getByRole("option", { name: "Host", exact: true }).click();
          await held().toMatchObject({
            scope: { kind: "program" },
            mode: "host",
          });
          await blur();
        },
      );
    }
    case "settings-template-changes": {
      const section = page.getByRole("region", {
        name: "Programs",
        exact: true,
      });
      const row = section.getByRole("row").filter({
        has: page.getByRole("rowheader", {
          name: "Release engineering",
          exact: true,
        }),
      });
      return await shot(
        { "program-execution": row },
        async function showTemplateChanges() {
          await failedReview();
          await act("disconnect");
          await act("template-changed");
          await button("Settings").click();
          await expect(row.getByText("+ mount ~/Sources", { exact: true }))
            .toBeVisible();
          await expect(
            row.getByRole("button", {
              name: "Apply template changes (restarts the container)",
              exact: true,
            }),
          ).toBeEnabled();
          await section.evaluate((region) =>
            region.scrollIntoView({ block: "start" })
          );
          await blur();
        },
      );
    }
    case "cta-save-execution":
    case "settings-execution":
    case "settings-project-execution-held": {
      const dialog = page.getByRole("dialog", { name: /^Project settings:/ });
      const save = dialog.getByRole("button", {
        name: "Save execution",
        exact: true,
      });
      return await shot(
        scene === "cta-save-execution"
          ? { "primary-cta": save, "settings-dialog": dialog }
          : { "settings-dialog": dialog },
        async () => {
          const held = scene === "settings-project-execution-held"
            ? await holdChoice(page, "execution.set")
            : undefined;
          await failedReview();
          await act("seed-visual-discovered");
          await act("disconnect");
          const project = button(/^Project: otk/);
          await project.click();
          await page.getByText("Edit project", { exact: true }).click();
          const execution = dialog.getByRole("region", {
            name: "Execution",
            exact: true,
          });
          await expect(
            execution.getByRole("rowheader", {
              name: "Program Release engineering",
              exact: true,
            }),
          ).toBeVisible();
          await expect(
            execution.getByText("Overridden by this project", { exact: true }),
          ).toBeVisible();
          if (held || scene === "cta-save-execution") {
            await execution.getByRole("button", { name: /New sessions run on/ })
              .click();
            await page.getByRole("option", { name: /^Same as program\b/ })
              .click();
            if (!held) {
              await expect(save).toBeEnabled();
            } else {
              await save.click();
              await held().toMatchObject({
                scope: { kind: "project" },
                mode: "inherit",
              });
            }
          }
          await blur();
        },
      );
    }
    case "form-dock":
      return await shot({
        "task-crumbs": crumbs,
        transcript: reviewTranscript(),
        "form-dock": page.getByRole("region", {
          name: "Pending form",
          exact: true,
        }),
      }, async () => {
        await failedReview();
        await act("seed-visual-discovered");
        await act("disconnect");
        await act("thaw");
        await page.reload();
        await expect(page.getByRole("textbox", { name: "Report name" }))
          .toHaveValue("December release");
        await expect(page.getByText("Include check results", { exact: true }))
          .toBeVisible();
        await blur();
      });
    default:
      throw new Error(`No desktop scene implementation for ${scene}`);
  }
}
