// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { scrollTranscript } from "../../pages/transcript.ts";

test.use({ profile: "contract-messages-failure-ownership" });
test("messages.mixed-failure-reply-retains-assistant-usage-and-actions", {
  tag: ["@messages", "@contracts", "@composer"],
}, async ({ isolatedState: state, page }, info) => {
  await openSession(state, page, "tstv1-core");
  const reply = page.locator('[data-message="assistant"]');
  await expect(reply).toContainText(
    "Assistant answer survives the context failure.",
  );
  await expect(reply).toContainText("Retained native failure");
  await expect(reply.locator(".otk-message-footer")).toContainText(
    "fixture/model",
  );
  await expect(reply.locator(".otk-turn-usage > button")).toBeVisible();
  await reply.hover();
  await expect(reply.locator('[data-message-command="reply.copy"]'))
    .toBeVisible();
  await expect(reply.locator('[data-message-command="reply.fork"]'))
    .toBeVisible();
  await info.attach("mixed-failure-reply", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

for (const available of [true, false]) {
  test(
    `messages.retained-failure-reference-${
      available ? "acquires-and-focuses" : "reports-missing-source"
    }`,
    {
      tag: ["@messages", "@contracts", "@composer"],
    },
    async ({ isolatedState: state, page }) => {
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: available ? "hold" : "fail",
      });
      await openSession(state, page, "tstv1-core");
      const record = page.locator('[data-message="failure-old"]');
      await expect(page.locator('[data-message="history-49"]')).toBeVisible();
      await expect(record).toHaveCount(0);
      const editor = promptBox(page);
      await editor.fill("Keep this draft when revealing the error");
      await editor.press("Enter");
      const notice = page.locator(".otk-composer-notice");
      const toast = page.locator(".otk-toast").filter({
        hasText: "Retained native failure",
      });
      await expect(toast).toHaveCount(1);
      await expect(
        notice.getByRole("button", { name: "Show error", exact: true }),
      ).toHaveCount(0);
      const link = toast.getByRole("button", {
        name: "Show error",
        exact: true,
      });
      await expect(link).toBeVisible();
      const details = toast.getByRole("button", {
        name: "Details",
        exact: true,
      });
      // D87 ruling: the outbox rejection notification has no second disclosure.
      await expect(details).toHaveCount(0);
      const before =
        (await state.observe<{ pages: (string | null)[] }>()).pages.length;
      await scrollTranscript(page, false);
      await expect.poll(async () =>
        (await state.observe<{ pages: (string | null)[] }>()).pages.length
      ).toBeGreaterThan(before);
      if (available) {
        await expect(record).toContainText("Retained native failure");
        await expect(
          notice.getByRole("button", { name: "Details", exact: true }),
        ).toHaveCount(0);
        await link.click();
        await expect(record).toBeFocused();
        // Navigation to an existing record is not a retry or a dismissal.
        await expect(toast).toHaveCount(1);
      } else {
        await expect(record).toHaveCount(0);
        await expect(toast).toHaveCount(1);
        await expect(link).toBeEnabled();
      }
      await toast.getByRole("button", {
        name: "Dismiss notification",
        exact: true,
      }).click();
      await expect(toast).toHaveCount(0);
      await expect(record).toHaveCount(available ? 1 : 0);
      // D116: revealing or dismissing an error never changes input custody.
      await expectPrompt(editor, "");
      await scrollTranscript(page, true);
      await expect(page.locator('[data-role="user"][data-send-state="failed"]'))
        .toContainText("Keep this draft when revealing the error");
      await expect(page.locator(".otk-session-error")).toHaveCount(0);
    },
  );
}
