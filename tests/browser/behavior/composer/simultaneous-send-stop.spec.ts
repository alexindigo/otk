// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt as input } from "../../pages/composer.ts";
import { settledNativeReply } from "../../pages/transcript.ts";

test.use({ profile: "revert-native" });

test("composer.one-submit-control-queues-and-stops-during-a-reply", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Send and Stop",
  });
  const frames = await wire(page);
  await openSession(state, page, id, {
    leftCollapsed: true,
    rightCollapsed: true,
  });
  const row = page.locator(".otk-prompt-actions");
  // D106: "it must be ONE COMPONENT, where inside that component you swap one
  // button with another, so there is no chance that two buttons appear".
  const send = row.locator(".otk-composer-submit button");
  const stop = row.locator('button[data-action="stop"]');
  const steer = row.getByRole("button", { name: "Steer", exact: true });
  await expect(send).toHaveCount(1);
  await expect(send).toHaveAccessibleName("Send");
  await expect(send).toBeVisible();
  await expect(stop).toHaveCount(0);
  const held = await state.queue(["The held reply."], "held");
  const first = "Start the held reply.";
  const followUp = "Use this follow-up while the original reply is held.";
  const answer = "The follow-up was delivered.";
  try {
    await input(page).fill(first);
    await send.click();
    await expect.poll(async () => {
      const { requests } = await state.observe<{ requests: unknown[] }>({
        fields: ["requests"],
      });
      return receivedPrompt(requests, first);
    }, { timeout: 30_000 }).toBe(true);
    await expect(stop).toHaveAccessibleName("Stop");
    await expect(stop).toBeEnabled();
    await expect(send).toHaveCount(1);
    await expect(send).toHaveAccessibleName("Stop");
    const before = await send.boundingBox();
    await input(page).fill(followUp);
    await expect(send).toBeEnabled();
    await expect(send).toHaveAccessibleName("Send");
    await expect(stop).toHaveCount(0);
    await expect(steer).toHaveCount(0);
    expect(await send.boundingBox()).toEqual(before);
    await expect(send).toHaveAccessibleDescription(
      /Send - queued until the reply finishes/,
    );
    await state.queue([answer]);
    await send.click();
    const sent = page.locator("[data-role=user]").filter({ hasText: followUp });
    await expect(sent.getByText(followUp, { exact: true })).toBeVisible();
    const waiting = state.controller.info!.version.startsWith("1.")
      ? "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then."
      // V2 queues natively unless selection must wait for a turn boundary.
      : /^(Waiting in opencode's queue|Waiting for a turn boundary to switch model or agent)$/;
    await expect(sent.getByText(waiting, { exact: true })).toBeVisible();
    // Both prompts are admitted; only the first has reached the provider.
    expect(
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      ),
    ).toHaveLength(2);
    const { requests } = await state.observe<{ requests: unknown[] }>({
      fields: ["requests"],
    });
    expect(receivedPrompt(requests, followUp)).toBe(false);
    await expect(send).toHaveAccessibleName("Stop");
  } finally {
    await state.release(held.gate);
  }
  await settledNativeReply(state, id, answer);
  const restarted = await state.queue(["An interrupted reply."], "held");
  const restart = "Start another held reply so Stop can interrupt it.";
  try {
    await input(page).fill(restart);
    await send.click();
    await expect.poll(async () => {
      const { requests } = await state.observe<{ requests: unknown[] }>({
        fields: ["requests"],
      });
      return receivedPrompt(requests, restart);
    }, { timeout: 30_000 }).toBe(true);
    await input(page).fill("Keep this draft during Stop.");
    await expect(send).toHaveAccessibleName("Send");
    await send.focus();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect.poll(() =>
      frames.sent.some(({ frame }) =>
        frame.method === "session.abort" && frame.params?.sessionID === id
      )
    ).toBe(true);
    await expect(stop).toHaveCount(0);
    await expect(send).toBeFocused();
    await expect(input(page)).toHaveText("Keep this draft during Stop.");
  } finally {
    await state.release(restarted.gate);
  }
});
