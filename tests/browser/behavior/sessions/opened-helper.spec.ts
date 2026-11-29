// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import {
  subagent,
  subagentLamp,
  subagentRows,
  subagents,
} from "../../pages/crumbs.ts";
import { activity, sessionContext } from "../../pages/sessions.ts";

const tags = {
  tag: ["@sessions", "@composer", "@contracts", "@isolated"],
};
test.describe("delivered helper", () => {
  test.use({ profile: "contract-sessions-default" });
  test(
    "sessions.explicit-helper-stays-in-roster-until-closed",
    tags,
    async ({ isolatedState: state, page }) => {
      const parent = "tstv1-otk", child = "tstv1-urgent-child";
      await state.product("prefs.set", { key: "notify.toast", value: false });
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Review helper",
        sessions: [parent],
      });
      await openSession(state, page, parent);
      const pill = page.getByRole("button", { name: /^Subagents:/ });
      const menu = page.getByRole("menu", { name: "Subagents", exact: true });
      const row = menu.locator(`[data-subagent="${child}"]`);
      await activity(state, child, "hold");
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await row.locator(".otk-subagent-name").click();
      await expect(page).toHaveURL(new RegExp(`${child}$`));
      await activity(state, child, "release");
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "release",
        sessionID: child,
        target: "trail-delivery",
      });
      await page.locator(`[data-crumb="${parent}"]`).click();
      await page.reload();
      await expect(page).toHaveURL(new RegExp(`${parent}$`));
      await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
      await pill.click();
      await expect(row).toBeVisible();
      // A retained delivered child is present without inventing a new unseen lamp.
      await expect(row.locator(".otk-subagent-name .otk-status-light"))
        .toHaveAttribute("data-state", "none");
      await expect(page.getByRole("button", { name: "Clear finished" }))
        .toHaveCount(0);
      await page.keyboard.press("Escape");

      await page.locator(`[data-session="${child}"]`).click();
      await expect(page).toHaveURL(new RegExp(`${child}$`));
      await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
      await sessionContext(page, `[data-session="${child}"]`, "session.close");
      await expect(page).toHaveURL(new RegExp(`${parent}$`));
      await expect(pill).toHaveCount(0);
    },
  );
});

const prompt = (state: TestState, sessionID: string, text: string) =>
  state.product("session.prompt", {
    sessionID,
    mode: "normal",
    parts: [{ kind: "text", text }],
  });

test(
  "sessions.native-opened-helper-survives-clear-until-close",
  tags,
  async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await state.product("prefs.set", { key: "notify.toast", value: false });
    const parent = await seed(state, "Review helper results");
    const opened = await seed(
      state,
      "Review settings with the user",
      parent.nativeID,
    );
    const unseen = await seed(
      state,
      "Summarize layout checks",
      parent.nativeID,
    );
    const running = await seed(
      state,
      "Check the keyboard flow",
      parent.nativeID,
    );
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Settings review",
      sessions: [parent.id],
    });
    await openSession(state, page, parent.id);

    const pill = subagents(page);
    const menu = page.getByRole("menu", { name: "Subagents", exact: true });
    const reply = await state.queue([
      "The settings proposal is ready for review.",
    ], "held");
    try {
      await prompt(state, opened.id, "Prepare the settings proposal.");
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await subagent(page, opened.id).locator(".otk-subagent-name").click();
      await expect(page).toHaveURL(new RegExp(`${opened.id}$`));
    } finally {
      await state.release(reply.gate);
    }
    await expect(page.getByRole("region", { name: "Transcript", exact: true }))
      .toContainText("The settings proposal is ready for review.");
    const seen = page.locator(
      `[data-session="${opened.id}"] .otk-status-light`,
    );
    await expect(seen).toHaveAttribute("data-state", "none");
    await page.locator(`[data-crumb="${parent.id}"]`).click();
    await expect(pill).toHaveAccessibleName("Subagents: 1 opened");

    await state.queue(["Layout checks are complete."]);
    await prompt(state, unseen.id, "Summarize the layout checks.");
    await expect(pill).toHaveAccessibleName("Subagents: 1 finished, 1 opened");
    const hold = await state.queue(["Keyboard checks are complete."], "held");
    try {
      await prompt(state, running.id, "Check the keyboard flow.");
      await expect(pill).toHaveAccessibleName(
        "Subagents: 1 finished, 1 running, 1 opened",
      );
      await pill.click();
      for (
        const [group, id, lamp] of [
          ["Finished", unseen.id, "finished"],
          ["Running", running.id, "working"],
          ["Opened", opened.id, "none"],
        ]
      ) {
        const rows = menu.getByRole("group", {
          name: new RegExp(`${group} 1$`),
        });
        await expect(rows.locator("[data-subagent]")).toHaveCount(1);
        await expect(rows.locator(`[data-subagent="${id}"]`)).toBeVisible();
        await expect(subagentLamp(page, id)).toHaveAttribute(
          "data-state",
          lamp,
        );
        await expect(
          pill.locator(
            `.otk-live-count:has(.otk-status-light[data-state="${lamp}"])`,
          ),
        ).toHaveText("1");
      }
      for (
        const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"]]
      ) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.mouse.move(0, 0);
        await page.screenshot({
          path: info.outputPath(`d91-subagents-${name}.png`),
          fullPage: true,
          animations: "disabled",
        });
      }
      // D91: the title action remains the next tab stop when an unseen finish
      // is actually present. Opened helpers alone do not offer this action.
      const clear = page.getByRole("button", {
        name: "Clear finished",
        exact: true,
      });
      await page.keyboard.press("Escape");
      await expect(pill).toBeFocused();
      await page.keyboard.press("Enter");
      const first = menu.getByRole("menuitem").first();
      await expect(first).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(clear).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(first).toBeFocused();
      await clear.click();
      await expect(subagentRows(page)).toHaveCount(2);
      await expect(subagent(page, unseen.id)).toHaveCount(0);
      await expect(subagentLamp(page, opened.id)).toHaveAttribute(
        "data-state",
        "none",
      );
      await expect(pill).toHaveAccessibleName("Subagents: 1 running, 1 opened");
      await page.keyboard.press("Escape");
      await sessionContext(
        page,
        `[data-session="${opened.id}"]`,
        "session.close",
      );
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await expect(subagentRows(page)).toHaveCount(1);
      await expect(subagent(page, opened.id)).toHaveCount(0);
    } finally {
      await state.release(hold.gate);
    }
  },
);
