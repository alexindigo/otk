// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import { messages, prompt, reply } from "../../pages/composer.ts";
import { subagent, subagents, taskCrumb } from "../../pages/crumbs.ts";
import { sessionContext } from "../../pages/sessions.ts";

const send = (state: TestState, sessionID: string, text: string) =>
  state.product("session.prompt", {
    sessionID,
    mode: "normal",
    parts: [{ kind: "text", text }],
  });

for (
  const event of [
    "helper-finishes",
    "return-from-parent",
    "parent-turn",
    "reload-empty",
    "reload-draft",
    "send-draft",
    "reload-after-send",
  ] as const
) {
  test(`composer.helper-stays-editable-${event}`, {
    tag: ["@composer", "@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await state.product("prefs.set", { key: "theme", value: "otk-dark" });
    await state.product("prefs.set", { key: "notify.toast", value: false });
    const parent = await seed(state, "Release checklist");
    const helper = await seed(state, "Review the checklist", parent.nativeID);
    await state.product("tasks.create", {
      name: "Release review",
      directory: state.directory,
      sessions: [parent.id],
    });
    if (event === "return-from-parent" || event === "reload-after-send") {
      // D103/D104: both the return link and Close handoff need an Open parent.
      await state.product("sessions.opened", {
        sessionID: parent.id,
        opened: true,
      });
    }
    await openSession(state, page, parent.id);

    const pill = subagents(page);
    const crumb = taskCrumb(page, helper.id);
    const editor = prompt(page);
    const join = page.getByRole("button", { name: "Join the conversation" });
    const held = await state.queue(
      ["The checklist is ready to review."],
      "held",
    );
    const text = event === "reload-draft" || event === "send-draft" ||
        event === "reload-after-send"
      ? "Please check the last item too."
      : "";
    try {
      await send(state, helper.id, "Review the checklist.");
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await subagent(page, helper.id).locator(".otk-subagent-name").click();
      await expect(crumb).toHaveAttribute("aria-current", "page");
      await expect(join).toBeVisible();
      await join.click();
      if (text) await editor.fill(text);
    } finally {
      await state.release(held.gate);
    }
    await reply(state, page, helper.id, "The checklist is ready to review.");
    await expect(pill).toHaveAccessibleName("Subagents: 1 opened");

    if (event === "return-from-parent" || event === "parent-turn") {
      if (event === "return-from-parent") {
        await taskCrumb(page, parent.id).click();
        await pill.click();
        await subagent(page, helper.id).locator(".otk-subagent-name").click();
      }
      if (event === "parent-turn") {
        const response = "The parent is done planning the release.";
        await state.queue([response]);
        await send(state, parent.id, "Plan the release.");
        // Wait for the parent's real reply without changing the helper route.
        await expect.poll(async () =>
          (await messages(state, parent.id)).some((message) =>
            message.info.role === "assistant" &&
            message.parts.some((part) => part.text === response)
          )
        ).toBe(true);
        await expect(page.locator(`[data-session="${parent.id}"]`))
          .toHaveAttribute("data-status", "idle");
      }
    }
    const sent = event === "send-draft" || event === "reload-after-send";
    if (sent) {
      await state.queue(["The last item is checked."]);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await reply(state, page, helper.id, "The last item is checked.");
    }
    if (event.startsWith("reload-")) {
      await page.reload();
    }

    await expect(crumb).toHaveAttribute("aria-current", "page");
    if (event === "reload-draft") {
      await expect(editor).toContainText(text);
      await page.mouse.move(0, 0);
      const path = info.outputPath("helper-composer-after-reload.png");
      await page.screenshot({
        path,
        animations: "disabled",
      });
      await info.attach("helper-composer-after-reload", {
        path,
        contentType: "image/png",
      });
    }
    await expect(editor).toBeVisible();
    await expect(editor).toBeEditable();
    await expect(join).toBeHidden();
    await expect(editor).toHaveText(sent ? "" : text);

    if (event === "reload-after-send") {
      await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
      await sessionContext(
        page,
        `[data-crumb="${helper.id}"]`,
        "session.close",
      );
      await expect(taskCrumb(page, parent.id)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(pill).toHaveCount(0);
      await page.locator(`[data-session="${helper.id}"]`).click();
      await expect(crumb).toHaveAttribute("aria-current", "page");
      await expect(join).toBeVisible();
    }
  });
}
