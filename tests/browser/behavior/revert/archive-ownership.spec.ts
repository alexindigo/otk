// SPDX-License-Identifier: LGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";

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
  const branches = saved.getByRole("navigation", { name: "Saved branches" })
    .getByRole("button");
  await expect(branches).toHaveCount(2);
  await expect.poll(() =>
    page.evaluate((key) => localStorage.getItem(key), key)
  )
    .toBeNull();
  const messages = saved.getByRole("list", { name: "Saved branch messages" });
  const original = messages.locator(`[data-message="${boundary.id}"]`);
  const imported = messages.locator(`[data-message="${boundary.id}-other"]`);
  // 2.65: summaries can paint before the selected copy's body is read from
  // otk.db. The varying metadata above the list is not a body witness.
  await branches.nth(0).click();
  await expect(branches.nth(0)).toHaveAttribute("aria-current", "page");
  await messages.scrollIntoViewIfNeeded();
  await expect(original).toContainText("Original archive prompt");
  await expect(imported).toHaveCount(0);
  const reuse = messages.getByRole("button", {
    name: "Reuse prompt",
    exact: true,
  });
  await expect(reuse).toHaveCount(1);
  await branches.nth(1).click();
  await expect(branches.nth(1)).toHaveAttribute("aria-current", "page");
  await messages.scrollIntoViewIfNeeded();
  await expect(imported).toContainText("Original archive prompt");
  await expect(original).toHaveCount(0);
  await expect(reuse).toHaveCount(1);
  await branches.nth(0).click();
  await expect(branches.nth(0)).toHaveAttribute("aria-current", "page");
  await messages.scrollIntoViewIfNeeded();
  await expect(original).toContainText("Original archive prompt");
  await expect(imported).toHaveCount(0);
  await expect(reuse).toHaveCount(1);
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
  await input.fill("Do not discard my replacement");
  await input.press("Enter");
  const hold = page.locator(".otk-toast").filter({
    has: page.getByRole("button", { name: "Send anyway", exact: true }),
  });
  await expect(hold).toHaveCount(1);
  await expect(hold.getByRole("button", { name: "Dismiss notification" }))
    .toBeVisible();
  await expectPrompt(input, "Do not discard my replacement");
  expect((await state.product("session.get", { sessionID: source.id })).revert)
    .toBeTruthy();
  await restore.click();
  await expect(page.locator(".otk-messages")).toContainText(
    "Live history survives.",
  );
});
