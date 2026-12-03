// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

test.use({ profile: "composer-request-failure" });

test.describe("accepted send", () => {
  test.use({ profile: "isolated" });
  test("composer.2.229 D105: revert removes the footer verdict with its turn", {
    tag: ["@composer", "@revert", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "Revert past a failed send",
    });
    await wire(
      page,
      (frame) =>
        frame.t === "request" && frame.method === "session.outbox.enqueue"
          ? {
            ...frame,
            params: {
              ...frame.params,
              model: { provider: "fake", model: "scripte" },
            },
          }
          : frame,
    );
    await openSession(state, page, source.id);
    const input = promptBox(page);
    await input.fill("Revert from this failed prompt");
    await input.press("Enter");
    const notice = page.locator(".otk-composer-notice");
    const record = page.locator(
      '.otk-reply-end [role="alert"][aria-label^="Failed:"]',
    );
    await expect(record).toHaveCount(1);
    await expect(record).toBeVisible();
    await expect(notice).toHaveCount(0);
    const details = record.getByRole("button", {
      name: "Details",
      exact: true,
    });
    await details.click();
    await expect(record.locator(".otk-failure-detail-body")).toContainText(
      "scripte",
    );
    await details.click();

    // 1.19.3 leaves the native run busy after the invalid-model error. End
    // that run without the composer Stop action withdrawing the test prompt.
    if (info.project.name === "oc-1.19.3") {
      await state.product("session.abort", { sessionID: source.id });
      await expect(page.locator(`[data-session="${source.id}"]`))
        .toHaveAttribute("data-status", "idle");
    }

    const prompt = page.getByText("Revert from this failed prompt", {
      exact: true,
    });
    await prompt.scrollIntoViewIfNeeded();
    const bubble = prompt.locator("xpath=ancestor::article");
    await bubble.locator(".otk-user-bubble").focus();
    await bubble.locator('[data-message-command="prompt.revert"]').click();
    await page.getByRole("button", { name: "Confirm revert", exact: true })
      .click();
    await expect(page.locator(".otk-revert-group")).toContainText(
      "Reverted from",
    );
    await expect(record).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.locator(".otk-revert-group")).toBeVisible();
    await expect(record).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    const archive = page.locator(".otk-revert-group");
    const toggle = archive.locator(".otk-record-group-toggle");
    if (await toggle.getAttribute("aria-expanded") === "false") {
      await toggle.click();
    }
    await expect(archive).toContainText("Revert from this failed prompt");
    await expect(archive.locator('[data-native-record$="/request-failure"]'))
      .toHaveCount(0);
    await expect(record).toHaveCount(0);
    await info.attach("reverted-turn-without-verdict", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  });
});

test("messages.definitive-independent-rejection-has-one-session-pointer", {
  tag: ["@messages", "@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Independent rejection",
  });
  await openSession(state, page, source.id);
  let rejected = false;
  try {
    await state.product("session.prompt", {
      sessionID: source.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Independent rejected input" }],
    });
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
  const record = page.locator('[data-native-record$="/request-failure"]');
  await expect(record).toHaveCount(1);
  await expect(record).toContainText("opencode.config.ts");
  const pointer = page.locator(".otk-session-error");
  await expect(pointer).toHaveCount(0);
  await expect(page.locator(".otk-operation-feedback")).toHaveCount(0);
  await expect(page.locator(".otk-toast")).toHaveCount(0);
  await info.attach("independent-rejection-session-pointer", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await expect(record).toBeVisible();
});

test(
  "messages.another-client-composer-pointer-is-rendered-before-it-owns-the-view",
  {
    tag: ["@messages", "@composer", "@isolated"],
  },
  async ({ isolatedState: state, page, browser }, info) => {
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "Another client's rejected submission",
    });
    await openSession(state, page, source.id);
    const remote = await (await state.newContext(browser)).newPage();
    await openSession(state, remote, source.id);
    const input = promptBox(remote);
    const draft = "Keep the exact draft from this other client";
    await input.fill(draft);
    await input.press("Enter");
    const record = page.locator('[data-native-record$="/request-failure"]');
    await expect(record).toHaveCount(1);
    await expect(record).toContainText("opencode.config.ts");
    const rejected = remote.locator('[data-role="user"]').filter({
      hasText: draft,
    });
    await expect(rejected).toHaveCount(1);
    await expect(rejected).toContainText("Not sent");
    await expectPrompt(input, "");
    const toast = remote.locator(".otk-toast");
    await expect(toast).toHaveCount(1);
    await expect(toast).toContainText("Sending prompt failed");
    await expect(page.locator(".otk-operation-feedback")).toHaveCount(0);
    await expect(page.locator(".otk-toast")).toHaveCount(0);
    await expect(page.locator(".otk-session-error")).toHaveCount(0);
    await info.attach("remote-composer-displayed-pointer", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await toast.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(toast).toHaveCount(0);
    await expectPrompt(input, "");
    await expect(rejected).toHaveCount(1);
    await page.reload();
    await expect(record).toHaveCount(1);
    await expect(record).toContainText("opencode.config.ts");
    await expect(page.locator(".otk-toast")).toHaveCount(0);
    await expect(page.locator(".otk-session-error")).toHaveCount(0);
  },
);
