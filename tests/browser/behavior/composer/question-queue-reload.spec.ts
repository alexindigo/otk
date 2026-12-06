// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt, questions, tool } from "../../pages/attention.ts";
// Prompt ledger (landing 1): no bare "Queued"; the bubble names its reason.
import {
  holdUploads,
  messages,
  pendingChips,
  upload,
  waitingLabel,
} from "../../pages/composer.ts";
import { settledNativeReply } from "../../pages/transcript.ts";

test.use({ profile: "contract-attention-native" });

for (const variant of ["normal", "checkpoint-quota", "file-reading"] as const) {
  test(`composer.question-blocked-queue-survives-reload-${variant}`, {
    tag: ["@composer", "@messages", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Waiting for a question answer",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    await tool(state, "question", { questions: [questions[0]] });
    const firstReply = "The native question has been answered.";
    await state.queue([firstReply]);
    await prompt(page, "Ask me for a rendering choice.");
    const dock = page.getByRole("region", { name: "Pending question" });
    await dock.getByRole("button", { name: "Dismiss locally", exact: true })
      .click();
    const pending = () => state.product("question.list", { sessionID: id });
    const requestID = (await pending())[0].id;

    const text = "Run this only after my question answer.";
    const finalReply = "The queued prompt was delivered after the answer.";
    await state.queue([finalReply]);
    await prompt(page, text);
    const row = page.locator("[data-message][data-role=user]").filter({
      hasText: text,
    });
    const queued = row.getByText(waitingLabel);
    await expect(queued).toBeVisible();
    const messageID = (await row.getAttribute("data-message"))!;
    const native = async () =>
      (await messages(state, id)).filter(({ info, parts }) =>
        info.role === "user" && parts.some((part) => part.text === text)
      ).map(({ info }) => info.id);
    const enqueues = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        frame.params?.messageID === messageID
      );
    expect(await native()).toEqual([]);
    expect(enqueues()).toHaveLength(1);

    if (variant === "checkpoint-quota") {
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (
            this === sessionStorage && key.startsWith("otk.reload.v1:") &&
            !key.includes("/input/")
          ) {
            set.call(this, "test.p1.checkpoint-refused", "yes");
            throw new DOMException(
              "Test checkpoint quota",
              "QuotaExceededError",
            );
          }
          set.call(this, key, value);
        };
      });
      page.once("dialog", (dialog) => dialog.accept());
    } else if (variant === "file-reading") {
      const other = await state.native<{ id: string }>("/session", "POST", {
        title: "An unrelated draft with a pending read",
      });
      await openSession(state, page, other.id);
      await holdUploads(page);
      await upload(page, [{
        name: "held.png",
        mime: "image/png",
        bytes: "YQ==",
      }]);
      await expect(pendingChips(page)).toHaveCount(1);
      page.once("dialog", (dialog) => dialog.accept());
    }

    await page.reload();
    if (variant === "checkpoint-quota") {
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem("test.p1.checkpoint-refused")
        ),
      ).toBe("yes");
    }
    if (variant === "file-reading") await openSession(state, page, id);
    await expect(row).toHaveAttribute("data-message", messageID);
    await expect(queued).toBeVisible();
    expect((await pending()).map(({ id }) => id)).toEqual([requestID]);
    expect(await native()).toEqual([]);
    await state.product("question.reply", { requestID, answers: [["Typed"]] });
    await settledNativeReply(state, id, firstReply);
    await settledNativeReply(state, id, finalReply);
    expect(await native()).toEqual([messageID]);
    expect(enqueues()).toHaveLength(1);
  });
}
