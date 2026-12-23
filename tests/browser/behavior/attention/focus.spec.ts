// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  openLatestWork,
  revealAcquired,
  sessionStatus,
  showSessions,
} from "../../pages/transcript.ts";
import {
  primary,
  prompt,
  questions,
  reply,
  seed,
  tool,
} from "../../pages/attention.ts";

test.use({ profile: "contract-attention-native" });
test(
  "attention.question-transitions-focus-visible-controls-and-preserve-independent-focus",
  { tag: ["@attention", "@isolated"] },
  async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const session = await seed(state, "Focus ownership");
    const frames = await wire(page);
    await openSession(state, page, session.id);
    await tool(state, "question", { questions });
    await state.queue(["Answers recorded."]);
    // Keyboard submission preserves the original question-arrival focus precondition.
    await promptBox(page).fill(
      "Ask the interaction questions",
    );
    await promptBox(page).press("Enter");
    const dock = page.locator(".otk-question-dock");
    const first = dock.locator(".otk-question-item").nth(0);
    const second = dock.locator(".otk-question-item").nth(1);
    const active = first.locator(".otk-question-item-body");
    const action = page.locator(primary);
    await expect(promptBox(page)).toBeFocused();
    await active.locator("textarea").fill("My own output");
    await page.keyboard.press("Enter");
    await expect(action).toBeFocused();
    await expect(page.locator(".otk-question-dock")).toHaveCount(1);
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await info.attach(`question-single-owner-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    expect(
      await page.evaluate(() => {
        const card = document.querySelector(".otk-question-dock")!
          .getBoundingClientRect();
        return Array.from(document.querySelectorAll("*")).filter((e) => {
          const s = getComputedStyle(e), r = e.getBoundingClientRect();
          return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 &&
            (r.width > card.width + 1 || r.height > card.height + 1);
        }).map((e) => e.className);
      }),
    ).toEqual([]);
    expect(
      await action.evaluate((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !e.closest("[inert],[hidden]") &&
          e.matches("button,input,textarea,a[href]");
      }),
    ).toBe(true);
    await active.locator("button").first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(active.locator("button").nth(1)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(active.locator("textarea")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(action).toBeFocused();
    await dock.getByRole("button", { name: "Next unanswered" }).click();
    const details = second.locator(".otk-question-item-body");
    await details.locator("textarea").fill("My own details");
    await page.keyboard.press("Escape");
    await expect(action).toBeFocused();
    const collapse = dock.locator(".otk-question-collapse");
    await collapse.click();
    await expect(collapse).toBeFocused();
    await expect(dock.locator(".otk-question-body")).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    await collapse.click();
    // Reopening a disclosure retains the trigger.
    await expect(collapse).toBeFocused();
    await expect(action).toBeVisible();
    await active.locator("button").first().press("ArrowRight");
    await expect(second.getByRole("button", { name: /^Details/ }))
      .toHaveAttribute("aria-expanded", "true");
    await expect(details.locator("button").first()).toBeFocused();
    await action.click();
    await expect(page.locator(".otk-question-dock")).toHaveCount(0);
    await expect(promptBox(page)).toBeFocused();
    await reply(page, session.id, "Answers recorded.");
    expect(
      frames.sent.find(({ frame }) => frame.method === "question.reply")
        ?.frame.params?.answers,
    ).toEqual([["My own output"], ["My own details"]]);
    await openLatestWork(page);
    await page.locator("[data-tool=question] .otk-tool-toggle").click();
    await expect(page.locator(".otk-questions")).toContainText(
      "My own details",
    );
    await page.keyboard.press("Tab");
    for (
      const selector of [
        ".otk-user-bubble",
        ".otk-reply-start .otk-entity-pill", // WP2 reply identity.
        ".otk-turn-usage > button", // Reply clock is now noninteractive text.
      ]
    ) {
      // WP1: focus only an acquired row; opening answers can move the window.
      await revealAcquired(page, selector);
      await page.locator(selector).first().focus();
      await expect(page.locator(selector).first()).toHaveCSS(
        "outline-style",
        "solid",
      );
      await page.keyboard.press("Escape");
    }
    await tool(state, "question", { questions: [questions[0]] });
    await prompt(page, "Ask to skip");
    await expect(page.locator(".otk-question-dock")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(page.locator(".otk-question-dock")).toHaveCount(0);
    await expect(promptBox(page)).toBeFocused();
    await sessionStatus(page, session.id, "idle");
    await tool(state, "question", { questions: [questions[0]] });
    await prompt(page, "Ask while I use the sidebar");
    await expect(page.locator(".otk-question-dock")).toBeVisible();
    await showSessions(page);
    const search = page.locator('.otk-project-sessions input[type="search"]');
    await search.click();
    const [pending] = await state.product("question.list", {
      sessionID: session.id,
    });
    await state.product("question.reject", { requestID: pending.id });
    await expect(page.locator(".otk-question-dock")).toHaveCount(0);
    await expect(search).toBeFocused();
  },
);
