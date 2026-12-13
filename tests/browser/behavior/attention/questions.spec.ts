// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  expandTool,
  openLatestWork,
  revealAcquired,
  sessionStatus,
} from "../../pages/transcript.ts";
import {
  panel,
  primary,
  prompt,
  questions,
  reply,
  seed,
  tool,
} from "../../pages/attention.ts";

test.use({ profile: "contract-attention-native" });
test("attention.question-dismiss-moves-typed-answer-to-composer", {
  tag: ["@attention", "@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const asking = await seed(state, "Dismiss with an unsent answer");
  await openSession(state, page, asking.id);
  await tool(state, "question", { questions: [questions[0]] });
  await prompt(page, "Ask for an answer");
  const dock = page.getByRole("region", {
    name: "Pending question",
    exact: true,
  });
  await dock.getByRole("button", { name: /Type your own answer/ }).click();
  await dock.locator("textarea[name=question-answer]").fill(
    "Keep this unsent answer",
  );
  await dock.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(dock.getByRole("button", { name: "Show", exact: true }))
    .toBeVisible();
  await expect(dock.getByRole("heading", { name: "Choose the output" }))
    .toBeVisible();
  await expectPrompt(promptBox(page), "");
  await dock.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expectPrompt(promptBox(page), "Keep this unsent answer");
  await expect.poll(async () => {
    const active = await state.native<Record<string, { type: string }>>(
      "/session/status",
    );
    return active[asking.nativeID]?.type ?? "idle";
  }).toBe("idle");
  await sessionStatus(page, asking.id, "idle");
  await expect(page.getByRole("button", { name: "Stop", exact: true }))
    .toBeHidden();
  await state.queue(["New turn received."]);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await reply(page, asking.id, "New turn received.");
});

test("attention.question-answer-survives-session-switch", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const other = await seed(state, "Other session");
  const asking = await seed(state, "Asking session");
  let forward: (() => void) | undefined;
  let releaseResult: (() => void) | undefined;
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  await page.routeWebSocket("**/ws", (browser) => {
    const server = browser.connectToServer();
    let key: string | undefined;
    browser.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (frame.t === "request" && frame.method === "question.reply") {
        key = frame.ref.key;
        forward = () => server.send(message);
      } else server.send(message);
    });
    server.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (key && frame.t === "request.result" && frame.ref.key === key) {
        releaseResult = () => browser.send(message);
      } else browser.send(message);
    });
  });
  await openSession(state, page, other.id);
  await openSession(state, page, asking.id);
  await tool(state, "question", { questions: [questions[0]] });
  await state.queue(["Answer received."]);
  await prompt(page, "Ask for a choice");
  const dock = page.getByRole("region", { name: "Pending question" });
  const rail = dock.locator(".otk-dot-rail");
  await expect(rail).toHaveAttribute("data-variant", "arrival");
  const yellow = await page.locator("html").evaluate((root) =>
    getComputedStyle(root).getPropertyValue("--status-light-finished").trim()
  );
  expect(yellow).not.toBe("");
  await expect(rail).toHaveCSS("--rail-sweep-ink", yellow);
  await expect(rail).not.toHaveAttribute("data-state", "running");
  await dock.getByRole("button", { name: /Typed/ }).click();
  await expect(dock.getByRole("tab")).toHaveCount(0);
  await dock.getByRole("button", { name: "Send answer", exact: true }).click();
  try {
    await expect.poll(() => !!forward).toBe(true);
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(1);
    await page.locator(`[data-session="${other.id}"]`).click();
    expect(dialogs).toEqual([]);
    await expect(page).toHaveURL(new RegExp(`${other.id}$`));
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(0);
    await page.locator(`[data-session="${asking.id}"]`).click();
    await expect(dock).toBeVisible();
    await expect(dock.getByText("Typed", { exact: true })).toBeVisible();
    await expect(dock.getByRole("button", { name: "Send answer", exact: true }))
      .toBeDisabled();
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(1);
    if (info.project.name.startsWith("oc-2.")) {
      for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await info.attach(`answer-pending-${theme}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
      }
    }
    forward!();
    forward = undefined;
    await expect.poll(() => !!releaseResult).toBe(true);
    await expect(dock).toHaveCount(0);
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(0);
  } finally {
    forward?.();
    releaseResult?.();
  }
  await reply(page, asking.id, "Answer received.");
  expect(dialogs).toEqual([]);
});

test("attention.question-keyboard-multi-custom-confirm-and-real-rejection", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await seed(state, "Questions");
  await openSession(state, page, session.id);
  await tool(state, "question", { questions });
  await state.queue(["Answers recorded."]);
  await prompt(page, "Ask the interaction questions");
  const tabs = page.locator(".otk-question-dock .otk-tabs-strip [role=tab]"),
    active = page.locator(panel);
  await expect(tabs).toHaveCount(3);
  await expect(page.locator(".otk-question-options button").first()).not
    .toContainText("1.");
  await expect(
    page.getByRole("button", { name: "Dismiss", exact: true }),
  ).toHaveAccessibleDescription("Dismiss - ends the agent's run");
  await expect(
    page.getByRole("button", { name: "Hide", exact: true }),
  )
    .toBeVisible();
  await expect(page.locator(".otk-question-actions")).not.toContainText("j/k");
  expect(
    await page.evaluate(() => document.activeElement?.getAttribute("name")),
  ).toBeNull();
  await page.keyboard.press("1");
  await expectPrompt(promptBox(page), "");
  await expect(page.locator(".otk-question-dock p").first()).toContainText(
    "Choose the output",
  );
  await expect(page.locator(".otk-prompt")).toBeHidden();
  await tabs.first().click();
  // A native session update changes the header text without leaving the question.
  await state.product("session.rename", {
    sessionID: session.id,
    title: "Questions updated",
  });
  await expect(page.locator(".otk-question-dock .otk-takeover-where"))
    .toContainText("Questions updated");
  await expect(tabs.first()).toBeFocused();
  await page.keyboard.press("1");
  await expect(active.locator("button").first()).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(primary)).toHaveText("Next");
  await page.locator(primary).click();
  await expect(page.locator(primary)).toHaveText("Review");
  await expect(page.locator(".otk-question-dock .otk-surface-description"))
    .toHaveText(
      "Choose details Choose any.",
    );
  await tabs.nth(1).click();
  await page.keyboard.press("2");
  await expect(active.locator("button").nth(1)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await active.locator("[data-question-row]").last().click();
  await active.locator("textarea[name=question-answer]").fill("Custom detail");
  await page.keyboard.press("Enter");
  await expect(page.locator(primary)).toBeFocused();
  await expect(active.locator("button").nth(1)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("ArrowRight");
  await expect(active.locator("dd").first()).toHaveText("Typed");
  await expect(active.locator("dl")).toContainText("Tools, Custom detail");
  const geometry = await page.locator(".otk-question-dock").evaluate((dock) => {
    const buttons = dock.querySelectorAll(".otk-question-actions button"),
      a = buttons[0].getBoundingClientRect(),
      b = buttons[1].getBoundingClientRect();
    return {
      gap: b.left - a.right,
      right: b.right,
      actions:
        dock.querySelector(".otk-question-actions")!.getBoundingClientRect()
          .right,
      dock: dock.getBoundingClientRect().right,
    };
  });
  expect(geometry.gap).toBeGreaterThanOrEqual(4);
  expect(geometry.right).toBeLessThanOrEqual(geometry.actions);
  expect(geometry.actions).toBeLessThanOrEqual(geometry.dock - .5);
  await tabs.first().click();
  for (const key of ["l", "h", "l", "l"]) await page.keyboard.press(key);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(primary)).toHaveText("Send answers");
  await page.locator(primary).click();
  await expect(page.locator(".otk-question-dock")).toHaveCount(0);
  await openLatestWork(page);
  await page.locator("[data-tool=question] .otk-tool-toggle").click();
  await expect(page.locator(".otk-questions")).toContainText("Typed");
  await expect(page.locator(".otk-questions")).toContainText(
    "Tools, Custom detail",
  );
  // The answer detail can move the WP6 reply's prose outside the reader window.
  await revealAcquired(page, '[data-role="assistant"] .otk-text');
  await reply(page, session.id, "Answers recorded.");
  const history = await state.native<
    {
      parts: {
        tool?: string;
        state?: { metadata?: { answers?: string[][] } };
      }[];
    }[]
  >(`/session/${session.id}/message`);
  expect(
    history.flatMap((m) => m.parts).find((p) => p.tool === "question")?.state
      ?.metadata?.answers,
  ).toEqual([["Typed"], ["Tools", "Custom detail"]]);
  await tool(state, "question", { questions: [questions[0]] });
  await prompt(page, "Ask again, to reject");
  await expect(page.locator(".otk-question-dock")).toBeVisible();
  await expect(tabs).toHaveCount(0);
  await page.getByRole("button", { name: "Dismiss", exact: true })
    .click();
  await expect(page.locator(".otk-question-dock")).toHaveCount(0);
  await openLatestWork(page);
  await expandTool(page, "[data-tool=question][data-tool-status=denied]");
  await expect(page.locator("[data-tool-status=denied] .otk-questions dd"))
    .toHaveText("Dismissed");
  await expect(page.locator(".otk-prompt-actions")).not.toContainText(
    "esc again",
  );
  // A rejected tool can interrupt V2 without advancing its durable idle clock.
  // Join the actual native execution roster before checking its OTK projection.
  await expect.poll(async () => {
    const active = await state.native<Record<string, { type: string }>>(
      "/session/status",
    );
    return active[session.nativeID]?.type ?? "idle";
  }).toBe("idle");
  await sessionStatus(page, session.id, "idle");
});
