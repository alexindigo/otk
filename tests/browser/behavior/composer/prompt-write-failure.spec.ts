// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { sendPrompt } from "../../pages/composer.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";

test.use({ profile: "revert-native" });

declare global {
  interface Window {
    promptWriteFault: {
      attempts: { key: string; value: string }[];
      allow(): void;
    };
  }
}

/** Fail the real write-through, not the storage getter or the archive profile. */
function failPromptWrites(text: string) {
  const tab = globalThis as unknown as Window;
  const original = Storage.prototype.setItem;
  const attempts: Window["promptWriteFault"]["attempts"] = [];
  Storage.prototype.setItem = function setItem(this: Storage, key, value) {
    if (
      this === sessionStorage && key.startsWith("otk.reload.v1:") &&
      key.includes('/input/["prompts",') && value.includes(text)
    ) {
      attempts.push({ key, value });
      throw new DOMException(
        "Prompt storage quota exceeded",
        "QuotaExceededError",
      );
    }
    original.call(this, key, value);
  };
  tab.promptWriteFault = {
    attempts,
    allow() {
      Storage.prototype.setItem = original;
    },
  };
}

test("composer.failed-prompt-write-keeps-the-draft-and-retry-does-not-send", {
  tag: ["@composer", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const frames = await wire(page);
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Prompt write failure",
  });
  await openSession(state, page, id);
  const text = "Keep my unsaved draft in this composer";
  await page.evaluate(failPromptWrites, text);
  const input = promptBox(page);
  await input.fill(text);
  await sendPrompt(page);

  // Typing uses a scheduled write. Require evidence that Send also attempted
  // the synchronous draft -> sending write and that this write threw.
  function failedSendKey() {
    return page.evaluate(() => {
      const { attempts } = (globalThis as unknown as Window).promptWriteFault;
      return attempts.find(({ value }) =>
        value.includes('["phase",["value","sending"]]')
      )?.key;
    });
  }
  await expect.poll(failedSendKey).toBeDefined();
  const key = (await failedSendKey())!;
  function stored() {
    return page.evaluate((key) => sessionStorage.getItem(key), key);
  }
  const replacement = page.locator('[data-role="user"]').filter({
    hasText: text,
  });
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  const failure = page.getByRole("region", {
    name: "Notifications",
    exact: true,
  })
    .locator('.otk-toast[data-kind="error"]').filter({ has: retry });
  await expect(failure).toBeVisible();

  async function expectDraftWithoutDispatch() {
    await expectPrompt(input, text);
    await expect(replacement).toHaveCount(0);
    expect(
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        frame.params?.sessionID === id
      ),
    ).toHaveLength(0);
    const { requests } = await state.observe<{ requests: unknown[] }>({
      fields: ["requests"],
    });
    expect(receivedPrompt(requests, text)).toBe(false);
  }

  await expectDraftWithoutDispatch();
  expect((await stored())?.includes(text) ?? false).toBe(false);
  await page.evaluate(() =>
    (globalThis as unknown as Window).promptWriteFault.allow()
  );
  await failure.getByRole("button", { name: "Retry", exact: true }).click();
  const retained = await stored();
  expect(retained).toContain(text);
  expect(retained).toContain('["phase",["value","draft"]]');
  await expect(failure).toHaveCount(0);
  await expectDraftWithoutDispatch();
});
