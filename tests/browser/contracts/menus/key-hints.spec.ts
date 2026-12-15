// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { expectPrimaryBlocked, send } from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";
test.describe("live hints", () => {
  test.use({ profile: "contract-menus-hints" });
  test(
    "menus.command-hints-mounted-hidden-rebind-unbind-reset-and-native-actions",
    { tag: ["@menus", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      await openSession(state, page, "tstv1-core");
      const lamp = page.locator('[data-crumb="tstv1-core"] .otk-status-light');
      await expect(lamp).toHaveAttribute("data-state", "none");
      const button = send(page);
      const defaultTitle =
        "Prompt - send this draft, or queue it next if a reply is running. (Enter)";
      const reboundTitle =
        "Prompt - send this draft, or queue it next if a reply is running. (Ctrl+Enter)";
      // D44(A): while busy, Send's tooltip describes how the draft is delivered.
      const queueTitle = "Send - queued until the reply finishes";
      const reboundQueueTitle = `${queueTitle} Press Ctrl+Enter to queue.`;
      await expectPrimaryBlocked(button, "Write a message");
      await prompt(page).fill("Inspect current shortcut hints");
      await page.locator(".otk-keys-entry").click();
      await expect(page.locator('[data-binding="prompt.submit"] kbd'))
        .toHaveText("Enter");
      await expect(button).toHaveAttribute("aria-description", defaultTitle);
      await page.keyboard.press("Escape");
      await state.product("prefs.set", {
        key: "keymap",
        value: {
          "prompt.submit": "Ctrl+Enter",
          "prompt.newline": "Alt+Enter",
          "session.interrupt": "Ctrl+q",
          "palette.open": "Ctrl+j",
        },
      });
      await page.locator(".otk-keys-entry").click();
      await expect(page.locator('[data-binding="prompt.submit"] kbd'))
        .toHaveText("Ctrl+Enter");
      await expect(button).toHaveAttribute("aria-description", reboundTitle);
      // Style7 ProjectInbox owns navigation (style7fix note; decision 54).
      await expect(
        page.getByRole("button", {
          name: "Search commands",
          exact: true,
          includeHidden: true,
        }),
      )
        .toHaveAttribute(
          "aria-description",
          "Command search - open the searchable list of actions and navigation. (Ctrl+J)",
        );
      await page.keyboard.press("Escape");
      await page.reload();
      await prompt(page).fill("Inspect saved shortcut hints");
      await page.locator(".otk-keys-entry").click();
      await expect(page.locator('[data-binding="prompt.submit"] kbd'))
        .toHaveText("Ctrl+Enter");
      await expect(button).toHaveAttribute("aria-description", reboundTitle);
      await page.keyboard.press("Escape");
      await prompt(page).fill("First line");
      await page.keyboard.press("Alt+Enter");
      await expectPrompt(prompt(page), "First line\n");
      expect((await state.observe<{ sends: unknown[] }>()).sends).toHaveLength(
        0,
      );
      await page.keyboard.press("Control+Enter");
      await expectPrompt(prompt(page), "");
      await expect.poll(async () =>
        (await state.observe<{ sends: { parts: unknown[] }[] }>()).sends.map(
          (send) => send.parts,
        )
      ).toEqual([[{ kind: "text", text: "First line\n" }]]);
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "hold",
      });
      await expect(lamp).toHaveAttribute("data-state", "working");
      await prompt(page).fill("Inspect queued shortcut hint");
      await expect(button).toHaveAttribute(
        "aria-description",
        reboundQueueTitle,
      );
      await page.keyboard.press("Control+q");
      await expect(page.locator("[data-interrupt-confirmation]"))
        .toHaveAccessibleDescription(
          /Ctrl\+Q again to interrupt/,
        );
      expect((await state.observe<{ aborts: number }>()).aborts).toBe(0);
      await page.keyboard.press("Control+q");
      await expect(page.locator("[data-interrupt-confirmation]")).toHaveCount(
        0,
      );
      await expect.poll(async () =>
        (await state.observe<{ aborts: number }>()).aborts
      ).toBe(1);
      await expect(lamp).toHaveAttribute("data-state", "none");
      await prompt(page).fill("Inspect reset shortcut hints");
      await expect(button).toHaveAttribute("aria-description", reboundTitle);
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "hold",
      });
      await expect(lamp).toHaveAttribute("data-state", "working");
      await expect(button).toHaveAttribute(
        "aria-description",
        reboundQueueTitle,
      );
      await state.product("prefs.set", {
        key: "keymap",
        value: {
          "prompt.submit": "",
          "prompt.newline": "",
          "session.interrupt": "",
        },
      });
      await page.locator(".otk-keys-entry").click();
      await expect(page.locator('[data-binding="prompt.submit"] kbd'))
        .toHaveText("Unbound");
      await expect(button).toHaveAttribute(
        "aria-description",
        queueTitle,
      );
      await page.keyboard.press("Escape");
      await state.product("prefs.set", { key: "keymap", value: {} });
      await page.locator(".otk-keys-entry").click();
      await expect(page.locator('[data-binding="prompt.submit"] kbd'))
        .toHaveText("Enter");
      await expect(button).toHaveAttribute(
        "aria-description",
        `${queueTitle} Press Enter to queue.`,
      );
      await page.keyboard.press("Escape");
    },
  );
  test("menus.dialog-editor-no-static-hints-save-cancel-native-focus", {
    tag: ["@menus", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    await openSession(state, page, "tstv1-core");
    await prompt(page).fill("Keep this prompt");
    const edit = page.getByRole("button", { name: "Edit prompt", exact: true });
    await edit.click();
    const editor = page.locator("textarea[name=editor]");
    await expect(editor).toHaveValue("Keep this prompt");
    const close = page.locator("dialog[open] .otk-surface-title").getByRole(
      "button",
      { name: "Close Edit prompt", exact: true },
    );
    await expect(close.locator("svg")).toBeVisible();
    await expect(close).toHaveText("");
    await expect(page.locator(".otk-editor p")).toHaveText(
      "Save to keep changes",
    );
    await editor.fill("Saved prompt");
    await page.locator(".otk-editor footer button").last().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expectPrompt(prompt(page), "Saved prompt");
    // D127: the revealed composer takes focus when the modal releases it.
    await expect(prompt(page)).toBeFocused();
    await page.locator(".otk-keys-entry").click();
    await expect(page.locator('[data-binding="session.interrupt"]'))
      .toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await edit.click();
    await editor.fill("Cancel this edit");
    await page.keyboard.press("Escape");
    const review = page.getByRole("group", { name: "Discard changes?" });
    await expect(review.getByRole("button", { name: "Keep editing" }))
      .toBeFocused();
    await review.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expectPrompt(prompt(page), "Saved prompt");
    await expect(prompt(page)).toBeFocused();
  });
});
test.describe("permission widget keys", () => {
  test.use({ profile: "contract-menus-permission" });
  test("menus.permission-fixed-keys-respect-text-focus-and-review-layers", {
    tag: ["@menus", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/#/local/tstv1-core`);
    // WP7a adds local dismissal without changing the three remote actions.
    await expect(page.locator(".otk-permission-actions [data-request-dismiss]"))
      .toBeVisible();
    const buttons = page.locator(
      ".otk-permission-actions button:not([data-request-dismiss])",
    );
    await expect(buttons).toHaveCount(3);
    expect(
      await buttons.evaluateAll((items) =>
        items.map((item) => item.getAttribute("aria-description"))
      ),
    ).toEqual([
      expect.stringMatching(
        /^Permission - grant only this request\. \(1 when focused\)/,
      ),
      "Future permission - review a rule that allows later matching requests. (2 when focused)",
      "Permission rejection - review denying this request and optionally add a reason. (3 when focused)",
    ]);
    await page.locator(".otk-permission-actions input").click();
    await page.keyboard.press("1");
    await expect(page.locator(".otk-permission-actions input")).toHaveValue(
      "1",
    );
    expect((await state.observe<{ replies: unknown[] }>()).replies).toEqual([]);
    await buttons.nth(1).focus();
    await page.keyboard.press("2");
    await expect(page.locator(".otk-permission-confirm")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-permission-confirm")).toHaveCount(0);
    await page.keyboard.press("3");
    await expect(page.locator(".otk-permission-reject")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-permission-reject")).toHaveCount(0);
    await page.keyboard.press("1");
    await expect.poll(async () =>
      (await state.observe<{ replies: { reply: string }[] }>()).replies.map(
        (r) => r.reply,
      )
    ).toEqual(["once"]);
  });
});
test.describe("question widget keys", () => {
  test.use({ profile: "contract-menus-question" });
  test("menus.question-escape-keeps-answer-then-skips-from-controls", {
    tag: ["@menus", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/#/local/tstv1-core`);
    const dismiss = page.getByRole("button", { name: "Dismiss", exact: true });
    await expect(dismiss)
      .toHaveAccessibleDescription("Dismiss - ends the agent's run"); // D109/D111: Escape hides instead.
    const answer = page.locator("textarea[name=question-answer]");
    await answer.fill("Keep my answer");
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-question-actions .otk-primary"))
      .toBeFocused();
    expect((await state.observe<{ answers: unknown[] }>()).answers).toEqual([]);
    await expect(answer).toHaveValue("Keep my answer");
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-question-dock")).toHaveCount(0);
    expect((await state.observe<{ answers: unknown[] }>()).answers).toEqual([]);
    await page.getByRole("region", { name: "Pending question", exact: true })
      .getByRole("button", { name: "Show", exact: true }).click();
    await expect(answer).toHaveValue("Keep my answer");
    await dismiss.click();
    await expect.poll(async () =>
      (await state.observe<{ answers: unknown[] }>()).answers
    ).toEqual([null]);
  });
});
