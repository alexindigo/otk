// SPDX-License-Identifier: LGPL-3.0-only
import { readFile } from "node:fs/promises";
import {
  type Browser,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import type { TestState } from "../fixtures/test-state.ts";
import { promptBox } from "../support/prompt.ts";
import {
  text as terminalText,
  viewport as terminalViewport,
} from "../pages/terminal.ts";
import type { Rect } from "./regions.ts";
import { registry, type visualRun } from "./artifacts.ts";
const reviewImage = new URL(
  "../../support/visual-canon-review.png",
  import.meta.url,
);
const VISUAL_REVIEW = "tstv1-canonical-review";
const VISUAL_TIME = 1_790_000_000_000;

export async function desktopScenes(
  browser: Browser,
  state: TestState,
  run: Awaited<ReturnType<typeof visualRun>>,
  settle: (page: Page) => Promise<void>,
) {
  const act = (
    action:
      | "hold"
      | "release"
      | "freeze"
      | "thaw"
      | "succeed"
      | "fail"
      | "disconnect"
      | "stop",
  ) =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      action,
      sessionID: VISUAL_REVIEW,
    });
  await act("hold");
  const collapsedLayout = () =>
    state.product("layout.patch", {
      leftWidth: 248,
      rightWidth: 320,
      leftCollapsed: false,
      rightCollapsed: true,
      rightView: "sessions",
    });
  await collapsedLayout();
  const width = 1280;
  const desktopContext = () =>
    state.newContext(browser, {
      viewport: { width, height: registry.height },
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
  let context = await desktopContext();
  let page = await context.newPage();
  await page.clock.setFixedTime(VISUAL_TIME);
  const openReview = async () => {
    await page.goto(`${state.url}/#/local/${VISUAL_REVIEW}`);
    await expect(reviewTranscript()).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-theme",
      "otk-dark",
    );
  };
  const freshPage = async () => {
    await context.close();
    await collapsedLayout();
    context = await desktopContext();
    page = await context.newPage();
    await page.clock.setFixedTime(VISUAL_TIME);
  };
  const shot = async (
    scene: string,
    regions: Record<string, Locator>,
    ready: () => Promise<void>,
  ) => {
    await test.step(`${scene}@${width}`, async () => {
      const start = performance.now();
      const bounds: Record<string, Rect> = {};
      let failure: unknown;
      try {
        await ready();
        await settle(page);
        await expect(page.locator(".is-scrolling")).toHaveCount(0);
        expect(Object.keys(registry.frames[`${scene}@${width}`]).sort())
          .toEqual(Object.keys(regions).sort());
        for (const [id, locator] of Object.entries(regions)) {
          await expect(locator).toBeInViewport();
          const { x, y, width, height } = (await locator.boundingBox())!;
          bounds[id] = [x, y, width, height];
        }
      } catch (error) {
        failure = error;
      }
      await run.capture(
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
  const sidebar = page.getByRole("complementary", {
    name: "Projects",
    exact: true,
  });
  const crumbs = page.locator(".otk-task-crumbs");
  const toolbar = page.locator(
    ".otk-prompt:not([hidden] *) .otk-prompt-actions",
  );
  const input = page.locator(".otk-prompt:not([hidden] *) .otk-prompt-field");
  const meter = page.getByRole("meter", { name: "Context window used" });
  const panel = page.locator(".otk-right-panel");
  const opened = page.locator(
    ".otk-list-picker[popover]:popover-open, .otk-picker-panel[popover]:popover-open, .otk-prompt [popover]:popover-open",
  ).first();
  const blur = async () => {
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur()
    );
  };
  const closePicker = async () => {
    await page.keyboard.press("Escape");
    await blur();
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
  try {
    await openReview();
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
    await heldCatalog();
    // Issue 2.214: enforce this in the historical replay, before the fix can
    // provide the first approved held-catalog baseline.
    if (process.env.OTK_VISUAL_HELD_REPLAY === "1") {
      await test.step("composer-catalog-pending@1280", async () => {
        await settle(page);
        await page.screenshot({
          path: test.info().outputPath("composer-catalog-pending.png"),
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
    await shot("composer-model", {
      "composer-toolbar": toolbar,
      "model-menu": opened,
      "task-crumbs": crumbs,
    }, async () => {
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
    await closePicker();
    await shot("composer-agent", {
      "composer-toolbar": toolbar,
      "agent-menu": opened,
      "task-crumbs": crumbs,
    }, async () => {
      await button(/^Agent: Build/).click();
      await expect(page.getByRole("option", { name: /^Plan/ })).toBeEnabled();
      await expect(page.getByRole("option", { name: /^Review/ })).toBeEnabled();
    });
    await closePicker();
    await shot("composer-variant", {
      "composer-toolbar": toolbar,
      "variant-menu": opened,
      "task-crumbs": crumbs,
    }, async () => {
      await button(/^Variant: High/).click();
      await expect(page.getByRole("option", { name: "Medium", exact: true }))
        .toBeEnabled();
      await expect(page.getByRole("option", { name: "High", exact: true }))
        .toHaveAttribute("aria-selected", "true");
    });
    await closePicker();
    await shot("composer-draft", {
      "composer-toolbar": toolbar,
      "composer-input": input,
      "task-crumbs": crumbs,
    }, async () => {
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
    });
    await shot("transcript-reply", {
      transcript,
      "task-crumbs": crumbs,
      "composer-toolbar": toolbar,
      "composer-input": input,
      sidebar,
    }, async () => {
      await expect(
        transcript.getByText("The panels match the mockup.", { exact: false }),
      ).toBeVisible();
      await expect(transcript.getByRole("button", { name: /^Work log:/ }))
        .toBeVisible();
      await expect(
        transcript.getByRole("button", { name: "Copy reply", exact: true }),
      ).toBeVisible();
      await expect(transcript.getByText(/1 model call.*42\.4K tokens.*\$0\.17/))
        .toBeVisible();
      await expect(transcript.getByText("panel-mockup.png", { exact: false }))
        .toBeVisible();
      await expect(sidebar.getByText("Release engineering", { exact: true }))
        .toBeVisible();
      await expect(page.locator(".otk-discovered-label")).toBeVisible();
      await expect(sidebar.getByRole("img", { name: "Working", exact: true }))
        .toBeVisible();
    });
    await shot("terminal-dock", {
      "terminal-dock": page.getByRole("region", {
        name: "Terminal",
        exact: true,
      }),
      "composer-toolbar": toolbar,
      "composer-input": input,
    }, async () => {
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
    const panelTab = async (name: string) => {
      await tab(name).click();
      await expect(tab(name)).toHaveAttribute("aria-selected", "true");
      await blur();
    };
    await shot("panel-sessions", { "right-panel": panel }, async () => {
      if (!await panel.isVisible()) await button("Open right panel").click();
      await expect(panel.getByText("Release review", { exact: true }))
        .toBeVisible();
      await expect(panel.getByText("Review release evidence", { exact: true }))
        .toBeVisible();
      await blur();
    });
    await shot("panel-timeline", { "right-panel": panel }, async () => {
      await panelTab("Timeline");
      await expect(
        panel.getByText("Check the release checklist", { exact: false }),
      ).toBeVisible();
    });
    await shot("panel-work-collapsed", { "right-panel": panel }, async () => {
      await transcript.getByRole("button", { name: /^Work log:/ }).click();
      await expect(panel.locator('[data-tool="bash"]')).toBeVisible();
      await expect(panel.getByText("PASS  Panel navigation", { exact: false }))
        .toBeHidden();
      await blur();
    });
    await shot("panel-work-expanded", { "right-panel": panel }, async () => {
      await panel.locator('[data-tool="bash"]').getByRole("button", {
        expanded: false,
      }).click();
      await expect(panel.getByText("PASS  Panel navigation", { exact: false }))
        .toBeVisible();
      await blur();
    });
    await shot("panel-images-yours", { "right-panel": panel }, async () => {
      await panelTab("Images");
      await expect(button("Your images")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await imageReady(panel, "panel-mockup.png");
    });
    await shot("panel-images-agent", { "right-panel": panel }, async () => {
      await button("Agent images").click();
      await expect(button("Agent images")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await imageReady(panel, "panel-review.png");
      await blur();
    });
    const imageDialog = page.getByRole("dialog");
    await shot("image-dialog", {
      "image-dialog": imageDialog,
      "right-panel": panel,
    }, async () => {
      await (await imageReady(panel, "panel-review.png")).click();
      const original = imageDialog.getByRole("img", {
        name: "panel-review.png",
      });
      await expect(original).toBeVisible();
      await expect.poll(() =>
        original.evaluate((img: HTMLImageElement) => img.naturalWidth)
      ).toBe(512);
    });
    await freshPage();
    await shot("permission-dock", {
      "permission-dock": page.locator(".otk-permission-dock"),
    }, async () => {
      await act("freeze");
      await openReview();
      await expect(button("Allow once")).toBeVisible();
      await expect(
        page.getByText("deno task check:release", { exact: true }).first(),
      ).toBeVisible();
      await blur();
    });
    await act("stop");
    await expect(button("Allow once")).toBeHidden();
    await freshPage();
    const activity = page.locator(".otk-right-panel");
    await shot("panel-activity", { "right-panel": activity }, async () => {
      await openReview();
      if (!await activity.isVisible()) await button("Open right panel").click();
      await panelTab("Activity");
      await expect(
        activity.getByText("deno task check:release", { exact: false }).first(),
      ).toBeVisible();
    });
    await freshPage();
    await shot(
      "transcript-running",
      {
        transcript: reviewTranscript(),
        "composer-toolbar": page.locator(
          ".otk-prompt:not([hidden] *) .otk-prompt-actions",
        ),
      },
      async () => {
        await act("succeed");
        await openReview();
        const transcript = reviewTranscript();
        await expect(transcript.locator(".otk-response-progress"))
          .toBeVisible();
        await page.reload();
        await expect(
          transcript.getByText("I am checking the latest report bundle."),
        ).toBeVisible();
        await expect(transcript.locator(".otk-response-progress"))
          .toBeVisible();
      },
    );
    await freshPage();
    await shot(
      "transcript-error",
      { transcript: reviewTranscript() },
      async () => {
        await act("fail");
        await openReview();
        const error = reviewTranscript().getByText(
          "The provider could not finish the report. Try again.",
          { exact: false },
        );
        await expect(error).toBeVisible();
        await page.reload();
        await expect(error).toBeVisible();
      },
    );
    const settings = page.getByRole("region", {
      name: "Settings",
      exact: true,
    });
    await shot("settings-programs", { "settings-body": settings }, async () => {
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
    await freshPage();
    await act("disconnect");
    const dialog = page.getByRole("dialog", { name: /^Project settings:/ });
    await shot(
      "settings-execution",
      { "settings-dialog": dialog },
      async () => {
        await openReview();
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
        await blur();
      },
    );
    await freshPage();
    await shot("form-dock", {
      "form-dock": page.getByRole("region", {
        name: "Pending form",
        exact: true,
      }),
    }, async () => {
      await act("thaw");
      await openReview();
      await expect(page.getByRole("textbox", { name: "Report name" }))
        .toHaveValue("December release");
      await expect(page.getByText("Include check results", { exact: true }))
        .toBeVisible();
      await blur();
    });
  } finally {
    await context.close();
  }
}
