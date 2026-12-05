// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { expectOtkNotice } from "../../pages/otk-notice.ts";

test.use({ profile: "contract-messages-pending-inventory" });
test(
  "messages.unsupported-inbox-loads-transcript-with-one-notice-and-no-repeated-requests",
  {
    tag: ["@messages", "@transport", "@contracts"],
  },
  async ({ isolatedState: state, page }, info) => {
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "fail",
    });
    const values = await state.observe<
      { form: string; permission: string; inboxReads: number }
    >();
    await openSession(state, page, values.form);
    const reason = "Queued messages aren't available on this server.";
    const expectInboxNotice = () =>
      expectOtkNotice(page, {
        title: "Queued messages unavailable",
        kind: "info",
        lifetime: "timed",
        reason,
      });
    await page.clock.install();
    const { card: notice, trigger } = await expectInboxNotice();
    await expect(page.locator(".otk-messages")).toContainText(
      "The transcript is still available.",
    );
    await expect(notice.getByRole("status")).toHaveAccessibleName(
      new RegExp(
        `^Queued messages unavailable: .*${reason.replaceAll(".", "\\.")}$`,
      ),
    );
    await expect(notice.locator(":scope > .otk-surface")).toHaveAttribute(
      "data-signal",
      "info",
    );
    await expect(trigger).toBeVisible();
    await expect(page.locator(".otk-session-notice")).toHaveCount(0);
    const transcript = page.locator(".otk-messages");
    const expectTranscript = async () => {
      await expect(transcript).toContainText(
        "The transcript is still available.",
      );
      await expect(transcript).not.toContainText(reason);
      await expect(page.locator(".otk-session-notice")).toHaveCount(0);
    };
    await expectTranscript();
    await expect(notice.getByRole("button", { name: /Retry/ })).toHaveCount(0);
    await expect(
      page.getByRole("alert").filter({ hasText: reason }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Retry messages", exact: true }),
    ).toHaveCount(0);
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await expect(notice.locator(".otk-surface[data-signal=info]"))
        .toBeVisible();
      await info.attach(`unsupported-inbox-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    await page.mouse.move(0, 0);
    await trigger.blur();
    await page.clock.runFor(6100);
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expectInboxNotice();
    await expectTranscript();
    await openSession(state, page, values.permission);
    await expectInboxNotice();
    await expectTranscript();
    await openSession(state, page, values.form);
    await expectInboxNotice();
    await expectTranscript();
    expect(
      (await state.observe<{ inboxReads: number }>()).inboxReads -
        values.inboxReads,
    ).toBe(1);
  },
);
