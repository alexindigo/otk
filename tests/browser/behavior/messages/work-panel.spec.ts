// SPDX-License-Identifier: LGPL-3.0-only
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Preferences } from "@otk/protocol";
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { expectViewportEnd } from "../../pages/viewport-commit.ts";
import {
  prompt,
  settledNativeReply,
  toolScript,
} from "../../pages/transcript.ts";

test.use({ profile: "messages-forms" });
const tags = { tag: ["@messages", "@isolated"] };
const olderPrompt = "Find the earlier project directory.";
const latestPrompt = "Check the current working directory.";
const olderAction = "Find project directory";
const latestAction = "Verify working directory";

const panel = (page: Page) => page.getByRole("tabpanel", { name: "Work log" });
const tab = (page: Page) =>
  page.getByRole("tab", { name: "Work log", exact: true });
const identity = (page: Page) =>
  panel(page).getByRole("button", { name: "Show reply" });
const previous = (page: Page) =>
  panel(page).getByRole("button", { name: "Previous reply" });
const next = (page: Page) =>
  panel(page).getByRole("button", { name: "Next reply" });
const rows = (page: Page) => panel(page).locator("[data-work-run]");
const strips = (page: Page) => page.locator(".otk-work-strip");

async function start(state: TestState, page: Page) {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Work log review",
  });
  await openSession(state, page, session.id);
  return session.id;
}

async function command(
  state: TestState,
  page: Page,
  session: string,
  text: string,
  description: string,
  shell = "pwd",
) {
  const answer = `Finished: ${description}.`;
  await toolScript(state, "bash", { command: shell, description }, answer);
  await prompt(page, text);
  await settledNativeReply(state, session, answer);
  await expect(page.locator(".otk-message-flow")).toContainText(answer);
}

async function twoReplies(state: TestState, page: Page) {
  const session = await start(state, page);
  await command(state, page, session, olderPrompt, olderAction);
  await command(state, page, session, latestPrompt, latestAction);
  await tab(page).click();
  await expect(identity(page)).toContainText(latestPrompt);
  return session;
}

test(
  "messages.work-panel.strip-opens-panel",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await command(state, page, session, latestPrompt, latestAction);
    await state.product("layout.patch", { rightCollapsed: true });
    await expect(panel(page)).toHaveCount(0);
    const strip = strips(page).last();
    await expect(strip).toBeVisible();
    await strip.locator("[data-run]").last().click();
    await expect(rows(page).filter({ hasText: latestAction })).toHaveClass(
      /\bis-selected\b/,
    );
    await expect(strip).toHaveAttribute("aria-current", "true");
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await expect(strip).not.toHaveAttribute("aria-current", "true");
    await strip.click({ position: { x: 4, y: 4 } });
    await expect(identity(page)).toContainText(latestPrompt);
  },
);

test(
  "messages.work-panel.strip-keyboard",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await command(state, page, session, latestPrompt, latestAction);
    await state.product("layout.patch", { rightCollapsed: true });
    await expect(panel(page)).toHaveCount(0);
    const strip = strips(page).last();
    await expect(strip).toHaveAccessibleName(
      `Work log: 1 action. ${latestAction}`,
    );
    // Tab from the preceding prompt control through the Variant C spine stops
    // until the reply's Work log strip receives focus.
    await page.locator(".otk-user-meta button").last().focus();
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press("Tab");
      if (await strip.evaluate((el) => document.activeElement === el)) break;
    }
    await expect(strip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(identity(page)).toContainText(latestPrompt);
    await expect(strip).toBeFocused();
  },
);

test(
  "messages.work-panel.strip-failure",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await command(
      state,
      page,
      session,
      latestPrompt,
      "Expected failure",
      "exit 7",
    );
    const strip = strips(page).last();
    await expect(strip).toContainText("1 failed");
    const reply = page.locator(".otk-messages [data-role=assistant]");
    const failure = reply.getByRole("alert").filter({
      hasText: "Expected failure failed",
    });
    await expect(reply.getByRole("alert")).toHaveCount(1);
    await failure.getByRole("button", { name: "Show in Work log" }).click();
    await expect(rows(page).first()).toHaveClass(/\bis-selected\b/);
    await expect(rows(page).first().locator(".otk-tool-toggle"))
      .toHaveAttribute("aria-expanded", "true");
  },
);

test(
  "messages.work-panel.no-transcript-log",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await command(state, page, session, latestPrompt, latestAction);
    await expect(strips(page)).toHaveCount(1);
    await expect(
      page.locator(
        ".otk-messages .otk-work-log, .otk-messages .otk-work-fold, .otk-messages [data-tool]",
      ),
    ).toHaveCount(0);
  },
);

test(
  "messages.work-panel.repeated-failures",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    // The release marker lives beside the leased project, not in its snapshots.
    const marker = join(state.directory, "..", ".release-third-attempt");
    const attempt = (n: number, command = `: attempt-${n}; exit 7`) =>
      state.controller.call("queueScript", {
        lease: state.lease.lease,
        chunks: [],
        tool: {
          name: "bash",
          input: { command, description: `Attempt ${n}` },
        },
      });
    await attempt(1);
    await attempt(2);
    // V1 may dispatch a tool before the provider sends its finish chunk. Hold
    // the actual command in the leased workspace, not the provider's response.
    await attempt(
      3,
      `timeout 60s sh -c 'until test -f ${
        JSON.stringify(marker)
      }; do sleep .1; done' && : attempt-3 && exit 7`,
    );
    const answer = "All three attempts exited with code 7.";
    await state.queue([answer]);
    await prompt(page, "Try the failing command three times.");
    const reply = page.locator('.otk-messages [data-role="assistant"]');
    await expect(strips(page).last()).toHaveAccessibleName(/2 failed/, {
      // This joins two native continuations; it is not a UI timing assertion.
      timeout: 45_000,
    });
    await expect(reply.getByRole("alert")).toHaveCount(1);
    const caption = /^\S+ failed: Exited with code 7 x[23]$/;
    const trigger = reply.getByRole("button", { name: caption });
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.press("ArrowRight");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const regionID = await trigger.getAttribute("aria-controls");
    const details = page.locator(`[id=${JSON.stringify(regionID)}]`);
    await expect(details.getByRole("alert")).toHaveCount(2);
    await expect(details.getByRole("alert").first()).toContainText("Attempt 1");
    await expect(details.getByRole("alert").last()).toContainText("Attempt 2");

    await writeFile(marker, "");
    await settledNativeReply(state, session, answer);
    await expect(trigger).toContainText("x3");
    await expect(trigger).toHaveAttribute("aria-controls", regionID!);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(trigger).toBeFocused();
    await expect(details.getByRole("alert")).toHaveCount(3);
    await expect(details.getByRole("alert").last()).toContainText("Attempt 3");
    await trigger.press("ArrowLeft");
    await expect(details).toBeHidden();
    await expect(reply.getByRole("alert")).toHaveCount(1);
    await reply.getByRole("button", { name: "Show in Work log" }).click();

    const row = rows(page);
    await expect(row).toHaveCount(1);
    await expect(row).toHaveClass(/\bis-selected\b/);
    const logTrigger = row.getByRole("button", { name: caption });
    await expect(logTrigger).toHaveAttribute("aria-expanded", "false");
    await logTrigger.click();
    const records = row.locator("[data-tool=bash]");
    await expect(records).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      await expect(records.nth(i)).toContainText(`attempt-${i + 1}`);
    }
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  },
);

test(
  "messages.work-panel.narrow",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await state.product("layout.patch", { rightCollapsed: true });
    await expect(page.getByRole("button", { name: "Open right panel" }))
      .toBeVisible();
    // Start the journey after the conversation has its final narrow geometry.
    // Keep this single-reply fixture scrollable without estimated older rows.
    await page.setViewportSize({ width: 720, height: 520 });
    await command(state, page, session, latestPrompt, latestAction);
    await expect(panel(page)).toHaveCount(0);
    const strip = strips(page).last();
    const transcript = page.locator(".otk-messages");
    await expect(strip).toBeInViewport();
    await expectViewportEnd(page);
    const position = await transcript.evaluate((port) => port.scrollTop);
    expect(position).toBeGreaterThan(0);
    await strip.click();
    const back = page.getByRole("button", { name: "Back to conversation" });
    await expect(back).toBeFocused();
    await back.click();
    await expect(strip).toBeFocused();
    await expectViewportEnd(page);
    expect(await transcript.evaluate((port) => port.scrollTop)).toBe(position);
  },
);

test(
  "messages.work-panel.close-before-open-publication",
  tags,
  async function closeBeforeOpenPublication({ isolatedState: state, page }) {
    const frames = await wire(page);
    const session = await start(state, page);
    await state.product("layout.patch", {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    await page.setViewportSize({ width: 600, height: 800 });
    await expect(page.getByRole("button", { name: "Open right panel" }))
      .toBeVisible();
    await command(state, page, session, latestPrompt, latestAction);

    const strip = strips(page).last();
    const back = page.getByRole("button", {
      name: "Back to conversation",
      exact: true,
    });
    const conversation = page.locator(".otk-main");
    const errors = page.locator('.otk-toast[data-kind="error"]');
    await expect(errors).toHaveCount(0);
    frames.hold(function isPrefs(frame) {
      return frame.t === "prefs";
    });
    try {
      await strip.click();
      await expect(back).toBeVisible();
      await expect(conversation).toHaveAttribute("inert", "");
      await expect(identity(page)).toContainText(latestPrompt);
      await expect(rows(page).filter({ hasText: latestAction })).toBeVisible();
      // Join the real open commit while its publication is still withheld.
      await expect.poll(function heldOpenPublication() {
        return frames.held.some(function showsOpenWork({ frame }) {
          const layout = (frame.prefs as Preferences).shellLayout;
          return layout.rightView === "work" && !layout.rightCollapsed;
        });
      }).toBe(true);
      await back.click();
      await expect(back).toHaveCount(0);
      await expect(conversation).not.toHaveAttribute("inert");
    } finally {
      frames.release();
    }

    await expect.poll(async function persistedLayout() {
      return (await state.product("prefs.get", {})).shellLayout;
    }).toMatchObject({ rightView: "work", rightCollapsed: true });
    // The strip reports its outcome before clearing busy. A closed sheet
    // alone says nothing about whether the opening action has settled.
    await expect(strip).toHaveAttribute("aria-busy", "false");
    await expect(errors, "Closing an already shown Work log is not a failure")
      .toHaveCount(0);
  },
);

test(
  "messages.work-panel.view",
  tags,
  async ({ isolatedState: state, page }) => {
    await twoReplies(state, page);
    await expect(previous(page)).toBeEnabled();
    await expect(next(page)).toBeDisabled();
    await expect(identity(page)).toContainText("1 action");
    await expect(identity(page)).toContainText("Worked for");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText([latestAction]);
    await expect(rows(page).first()).not.toContainText(
      /Step started|Step finished|Execution succeeded|Thought for/,
    );
  },
);

test(
  "messages.work-panel.prev-next",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await twoReplies(state, page);
    await previous(page).click();
    await expect(identity(page)).toContainText(olderPrompt);
    await expect(previous(page)).toBeDisabled();
    await command(
      state,
      page,
      session,
      "Inspect the directory once more.",
      "Inspect the directory",
    );
    await expect(identity(page)).toContainText(olderPrompt);
    await next(page).click();
    await expect(identity(page)).toContainText(latestPrompt);
    await next(page).click();
    await expect(identity(page)).toContainText(
      "Inspect the directory once more.",
    );
    await expect(next(page)).toBeDisabled();
    await command(
      state,
      page,
      session,
      "List the files one more time.",
      "List project files",
    );
    await expect(identity(page)).toContainText("List the files one more time.");
  },
);

test(
  "messages.work-panel.live",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await tab(page).click();
    await expect(panel(page)).toContainText("No work in this session yet.");
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "bash",
        input: {
          command: "sleep 5; pwd",
          description: "Inspect the active directory",
        },
      },
    });
    const held = await state.queue(["The active directory is ready."], "held");
    await prompt(page, "Check the active directory.");
    await expect(strips(page).last()).toContainText(
      /Inspect the active directory.*\d.*s/,
    );
    await expect(rows(page).first()).toContainText(/running.*\d.*s/i);
    await expect(rows(page).first().locator(".otk-activity-indicator"))
      .toBeVisible();
    await expect(identity(page).locator("em")).toHaveText("counting...");
    await expect(rows(page).first()).not.toContainText(/running/i);
    await expect(rows(page).first()).toContainText(/5(?:\.\d+)?s/);
    await state.release(held.gate);
    await settledNativeReply(state, session, "The active directory is ready.");
    await expect(identity(page)).toContainText("Worked for");
  },
);

test(
  "messages.work-panel.failure-row",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    await command(
      state,
      page,
      session,
      "Run the failing command.",
      "Expected failure",
      "exit 7",
    );
    await tab(page).click();
    const row = rows(page).first();
    await expect(row).toHaveClass(/\bis-failed\b/);
    await expect(row.locator(".otk-tool-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(row.getByRole("alert")).toContainText("Exited with code 7");
  },
);

test(
  "messages.work-panel.merged-run",
  tags,
  async ({ isolatedState: state, page }) => {
    const session = await start(state, page);
    for (const file of ["probe.txt", "AGENTS.md"]) {
      await state.controller.call("queueScript", {
        lease: state.lease.lease,
        chunks: [],
        tool: {
          name: "read",
          input: { filePath: `${state.directory}/src/${file}` },
        },
      });
    }
    await state.queue(["I read the requested files."]);
    await prompt(page, "Read the probe and local guide.");
    await settledNativeReply(state, session, "I read the requested files.");
    await tab(page).click();
    const group = rows(page).filter({
      has: page.getByRole("button", { name: "Read 2 files", exact: true }),
    });
    await expect(group).toHaveCount(1);
    const trigger = group.getByRole("button", {
      name: "Read 2 files",
      exact: true,
    });
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await expect(group.locator("[data-tool=read]")).toHaveCount(2);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
  },
);

test(
  "messages.work-panel.reload",
  tags,
  async ({ isolatedState: state, page }) => {
    await twoReplies(state, page);
    await previous(page).click();
    await expect(identity(page)).toContainText(olderPrompt);
    await page.reload();
    await expect(tab(page)).toHaveAttribute("aria-selected", "true");
    await expect(identity(page)).toContainText(latestPrompt);
  },
);

test(
  "messages.work-panel.show-reply-in-sheet",
  tags,
  async ({ isolatedState: state, page }) => {
    await twoReplies(state, page);
    await previous(page).click();
    await page.setViewportSize({ width: 720, height: 800 });
    await expect(
      page.getByRole("button", { name: "Back to conversation", exact: true }),
    ).toBeVisible();
    await identity(page).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(
      page.locator("[data-role=assistant]").filter({
        hasText: `Finished: ${olderAction}.`,
      }),
    ).toBeInViewport();
  },
);

test(
  "messages.work-panel.sample-2115",
  tags,
  async ({ isolatedState: state, page }) => {
    // Same native multi-step sample as messages.native-work-log-omits-step-and-success-bookkeeping.
    const session = await start(state, page);
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "bash",
        input: { command: "pwd", description: olderAction },
      },
    });
    await command(
      state,
      page,
      session,
      "Find the project directory and run the verification command.",
      "Verify the test command",
      "exit 7",
    );
    await tab(page).click();
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page)).toContainText([
      olderAction,
      "Verify the test command",
    ]);
    for (const row of await rows(page).all()) {
      await expect(row).not.toContainText(
        /Step started|Step finished|Execution succeeded|Thought for/,
      );
    }
    await expect(panel(page)).toContainText("Also recorded");
    await panel(page).getByRole("button", { name: /step marker/i }).click();
    await expect(panel(page).getByText("Step started", { exact: true }).first())
      .toBeVisible();
    await expect(rows(page)).toHaveCount(2);
  },
);
