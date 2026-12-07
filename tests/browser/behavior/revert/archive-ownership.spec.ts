// SPDX-License-Identifier: LGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt, revealSaved, wheelViewport } from "../../pages/transcript.ts";
import { deliveryNoticeAction } from "../../pages/delivery-notice.ts";

test.use({ profile: "revert-native" });
test("revert.saved-branch-switch-releases-excluded-reply-borrows", {
  tag: ["@revert", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Archive switch",
  });
  await openSession(state, page, source.id);
  await state.queue(["Original archive reply."]);
  await prompt(page, "Original archive prompt");
  await expect(page.locator(".otk-messages")).toContainText(
    "Original archive reply.",
  );
  await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Open copy", exact: true }),
  ).toBeVisible();
  // Build an independent legacy archive through public product reads, not by
  // reaching into the current browser codec's private representation.
  const session = await state.product("session.get", { sessionID: source.id });
  const archive = await state.product("history.messages", {
    sessionID: source.id,
    scope: { messageIDs: session.revert!.messageIDs },
  });
  const boundary = archive.items.find((m) => m.role === "user")!;
  const entry = await state.product("history.prompt", {
    sessionID: source.id,
    messageID: boundary.id,
  });
  expect(entry).not.toBeNull();
  const id = randomUUID();
  const scope = encodeURIComponent(JSON.stringify([
    new URL("/api/", state.url).href,
    archive.session.id,
  ]));
  const key = `otk.branch-history.v1/${scope}/${id}`;
  const legacy = {
    schema: 1,
    id,
    created: 1,
    session: archive.session,
    boundary: boundary.id,
    messages: archive.items.map((m) => ({
      ...m,
      id: m.id + "-other",
      ...(m.role === "assistant" && m.replyTo
        ? { replyTo: m.replyTo + "-other" }
        : {}),
    })),
    prompts: [{ messageID: boundary.id + "-other", entry }],
    turns: archive.turns,
    drafts: [],
    pending: false,
    replaced: false,
    bytes: 0,
  };
  await page.evaluate(({ key, legacy }) => {
    localStorage.setItem(key, JSON.stringify(legacy));
  }, { key, legacy });
  await page.reload();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("button", { name: "Open copy", exact: true })
    .click();
  const saved = page.getByRole("region", {
    name: "Saved earlier branch",
    exact: true,
  });
  await expect(saved).toContainText("Original archive prompt");
  const picker = saved.getByRole("navigation", { name: "Saved branches" });
  const branches = picker.getByRole("button");
  await expect(branches).toHaveCount(2);
  await expect.poll(() =>
    page.evaluate((key) => localStorage.getItem(key), key)
  )
    .toBeNull();
  const scroll = saved.locator(".otk-saved-messages");
  const messages = saved.getByRole("list", { name: "Saved branch messages" });
  const messageSelector = (id: string) =>
    `[data-message=${JSON.stringify(id)}]`;
  const archivedMessage = (id: string) => messages.locator(messageSelector(id));
  const reuse = messages.getByRole("button", {
    name: "Reuse prompt",
    exact: true,
  });
  const imported = boundary.id + "-other";
  // Wheel back to the picker, then read the exact saved paragraph. Wheeling to
  // the tail can unmount the body while leaving its article timestamp visible.
  for (const index of [0, 1, 0]) {
    await wheelViewport(scroll, -2_000);
    await expect(picker).toBeInViewport({ ratio: 1 });
    await branches.nth(index).click();
    await expect(branches.nth(index)).toHaveAttribute("aria-current", "page");
    await expect(branches.and(saved.locator('[aria-current="page"]')))
      .toHaveCount(1);
    const messageID = index === 0 ? boundary.id : imported;
    const paragraph = ".otk-user-bubble p";
    await revealSaved(scroll, `${messageSelector(messageID)} ${paragraph}`);
    const row = archivedMessage(messageID);
    await expect(row).toBeVisible();
    await expect(row.locator(paragraph)).toHaveText("Original archive prompt");
    await expect(row.locator(paragraph)).toBeInViewport({ ratio: 1 });
    await expect(archivedMessage(index === 0 ? imported : boundary.id))
      .toHaveCount(0);
    await expect(reuse).toHaveCount(1);
    await expect(
      row.locator("..").getByRole("button", {
        name: "Reuse prompt",
        exact: true,
      }),
    ).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test("revert.blocked-storage-getter-keeps-shell-and-live-history-usable", {
  tag: ["@revert", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    })
  );
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Blocked persistence",
  });
  await openSession(state, page, source.id);
  await state.queue(["Live history survives."]);
  await prompt(page, "Keep live history");
  await expect(page.locator(".otk-messages")).toContainText(
    "Live history survives.",
  );
  await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  const restore = page.getByRole("button", {
    name: "Restore conversation",
    exact: true,
  });
  await expect(restore).toBeVisible();
  const input = promptBox(page);
  const replacement = "Do not discard my replacement";
  await input.fill(replacement);
  await input.press("Enter");
  // Addendum 8: preservation failure is now a durable outbox choice.
  const hold = page.locator('[data-role="user"]').filter({
    hasText: replacement,
  });
  await expect(hold).toHaveCount(1);
  await expect(hold).toContainText("Earlier conversation not saved");
  await expect(await deliveryNoticeAction(hold, "Send anyway")).toBeVisible();
  await page.keyboard.press("Escape");
  await expectPrompt(input, "");
  expect((await state.product("session.get", { sessionID: source.id })).revert)
    .toBeTruthy();
  await restore.click();
  await expect(page.locator(".otk-messages")).toContainText(
    "Live history survives.",
  );
  await expect(hold).toContainText(
    "Not sent: The staged conversation is no longer active.",
  );
  await (await deliveryNoticeAction(hold, "Edit")).click();
  await expectPrompt(input, replacement);
  await expect(hold).toHaveCount(0);
  const { requests } = await state.observe<{ requests: unknown[] }>({
    fields: ["requests"],
  });
  expect(receivedPrompt(requests, "Keep live history")).toBe(true);
  expect(receivedPrompt(requests, replacement)).toBe(false);
});
