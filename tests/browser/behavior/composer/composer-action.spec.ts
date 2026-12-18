// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox, promptValue } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed, tool } from "../../pages/attention.ts";
// Prompt ledger (landing 1): no bare "Queued"; the bubble names its reason.
import { messages, reply, waitingLabel } from "../../pages/composer.ts";
import { send, stop } from "../../pages/primary-action.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
  settleComposerLayout,
} from "../../pages/notice-geometry.ts";

async function waitForProvider(state: TestState, prompt: string) {
  await expect.poll(async () => {
    const { requests } = await state.observe<{ requests: unknown[] }>({
      fields: ["requests"],
    });
    return requests.some((request) => {
      const body = JSON.stringify(request);
      return body.includes(prompt) &&
        !body.includes("Generate a title for this conversation:");
    });
  }, { timeout: 30_000, message: `Native provider received: ${prompt}` })
    .toBe(true);
}

for (const source of ["enter", "click"] as const) {
  test(
    `composer.action-${source}`,
    { tag: ["@composer", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const frames = await wire(page);
      const parent = await seed(state, "Composer activation");
      await openSession(state, page, parent.id);
      const button = send(page);
      const input = promptBox(page);
      const notice = page.locator(".otk-prompt-announcement");
      const activate = async () => {
        if (source === "enter") await input.press("Enter");
        else {
          const box = (await button.boundingBox())!;
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        }
      };
      const sends = () =>
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        );
      const stops = () =>
        frames.sent.filter(({ frame }) => frame.method === "session.abort");
      const refusal = async (reason: string) => {
        await settleComposerLayout(page);
        const draft = await promptValue(input), sent = sends().length;
        for (let i = 0; i < 2; i++) {
          const before = await noticeGeometry(page, [
            ".otk-messages",
            ".otk-composer",
            ".otk-prompt-field",
            ".otk-send-button",
          ]);
          await activate();
          if (source === "click") {
            // ebb7b155: unavailable primaries block pointer dispatch. The
            // disabled control exposes why; only Enter reaches the composer.
            await expect(button).toBeDisabled();
            await expect(button).toHaveAccessibleDescription(
              new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
            );
            await expect(notice.filter({ hasText: reason })).toHaveCount(0);
          } else {
            await expect(notice.filter({ hasText: reason })).toHaveCount(1);
            await expect(button).toHaveAccessibleDescription(
              new RegExp(reason),
            );
          }
          await expectNoticeGeometry(page, before);
          await expectPrompt(input, draft);
          expect(sends()).toHaveLength(sent);
        }
      };
      await refusal("Write a message");

      // A1 (2.320): normal prompt Send stays enabled while offline, admitting
      // into the browser held-send queue and pumping once on reconnect; Stop
      // stays disabled with "Reconnect to stop".
      await state.queue(["Offline held prompt received"]);
      await input.fill("Keep this draft while disconnected");
      await page.context().setOffline(true);
      frames.close();
      await expect(button).toBeEnabled();
      await activate();
      await expectPrompt(input, "");
      await expect(
        page.locator("[data-role=user]").filter({
          hasText: "Keep this draft while disconnected",
        }),
      ).toHaveCount(1);
      expect(sends()).toHaveLength(0);
      await expect(stop(page)).toBeDisabled();
      await expect(stop(page)).toHaveAccessibleDescription(
        /Reconnect to stop$/,
      );
      await page.context().setOffline(false);
      await expect.poll(() => sends().length, { timeout: 25000 }).toBe(1);
      await reply(state, page, parent.id, "Offline held prompt received");
      await input.fill("Start held turn after reconnect");
      await expect(button).toBeEnabled({ timeout: 25000 });

      const { gate } = await state.queue(["Held provider reply"], "held");
      await state.queue(["Second draft received"]);
      frames.hold((frame, request) =>
        frame.t === "request.result" &&
        request?.method === "session.outbox.enqueue" &&
        frame.ref?.key === sends()[1]?.frame.ref?.key
      );
      try {
        await activate();
        await expect.poll(() => frames.held.length).toBeGreaterThan(0);
        expect(sends()).toHaveLength(2);
        await expectPrompt(input, "");
        await expect(button).toHaveAccessibleName("Stop");
        await expect(stop(page)).toBeEnabled();
        if (source === "enter") {
          await activate();
          await expectPrompt(input, "");
          expect(sends()).toHaveLength(2);
          expect(stops()).toHaveLength(0);
        }
        // D117: join the local custody handoff, but keep native work held.
        frames.release();
        await input.fill("Second draft while receipt is held");
        await expect(button).toHaveAccessibleName("Send");
        await expect(button).toBeEnabled();
        await activate();
        await expect(
          page.locator("[data-role=user]").filter({
            hasText: "Second draft while receipt is held",
          }).getByText(waitingLabel),
        ).toBeVisible();
        // Packet 1 holds the second prompt in the durable outbox, not the tab.
        expect(sends()).toHaveLength(3);
        expect(JSON.stringify(await messages(state, parent.id)))
          .not.toContain("Second draft while receipt is held");
        expect(stops()).toHaveLength(0);
        await expectPrompt(input, "");
      } finally {
        frames.release();
      }
      await state.release(gate);
      await expect.poll(() => sends().length).toBe(3);
      await expectPrompt(input, "");
      await reply(state, page, parent.id, "Second draft received");
      await expect.poll(async () =>
        JSON.stringify(await messages(state, parent.id))
      )
        .toContain("Second draft while receipt is held");
    },
  );

  test(`composer.action-delegated-${source}`, {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    const parent = await seed(state, "Composer activation during delegation");
    await openSession(state, page, parent.id);
    const input = promptBox(page);
    const button = send(page);
    const status = (id: string) => page.locator(`[data-session="${id}"]`);
    const activation = () =>
      source === "enter" ? input.press("Enter") : button.click();
    const sends = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      );
    const receipt = async (count: number) => {
      await expect.poll(() => sends().length).toBe(count);
      const key = sends()[count - 1].frame.ref!.key;
      await expect.poll(
        () =>
          frames.received.find((frame) =>
            frame.t === "request.result" && frame.ref?.key === key
          )?.outcome,
        { timeout: 30_000 },
      ).toMatchObject({ ok: true });
    };
    await tool(state, "task", {
      subagent_type: "general",
      description: "Held helper",
      prompt: "Run the controlled helper",
    });
    const helper = await state.queue(["Held child response"], "held");
    await input.fill("Start native delegation");
    await button.click();
    await receipt(1);
    await waitForProvider(state, "Run the controlled helper");
    const children = () =>
      state.native<{ id: string }[]>(`/session/${parent.id}/children`);
    await expect.poll(async () => (await children()).length).toBe(1);
    const [child] = await children();
    const childID = child.id.startsWith("ses_")
      ? state.sessionID(child.id)
      : child.id;
    await expect(status(childID)).toHaveAttribute("data-status", "busy");
    await expect(status(parent.id)).toHaveAttribute("data-status", "busy");
    await input.fill("New message during native delegation");
    await expect(button).toHaveAccessibleName("Send");
    await expect(button).toBeEnabled();
    await activation();
    await expect(
      page.locator("[data-role=user]").filter({
        hasText: "New message during native delegation",
      }).getByText(waitingLabel),
    ).toBeVisible();
    expect(sends()).toHaveLength(2);
    expect(JSON.stringify(await messages(state, parent.id)))
      .not.toContain("New message during native delegation");
    expect(frames.sent.some(({ frame }) => frame.method === "session.abort"))
      .toBe(false);
    await expectPrompt(input, "");
    // Until release, these are actual held native runs, not elapsed-time hopes.
    await expect(status(parent.id)).toHaveAttribute("data-status", "busy");
    await expect(status(childID)).toHaveAttribute("data-status", "busy");
    await state.queue(["Parent answered"]);
    await state.queue(["Queued parent follow-up answered"]);
    await state.release(helper.gate);
    await receipt(2);
    await expect.poll(async () =>
      JSON.stringify(await messages(state, parent.id))
    )
      .toContain("New message during native delegation");
    await expect(status(parent.id)).toHaveAttribute("data-status", "idle");

    const held = await state.queue(["Reply to stop"], "held");
    await input.fill("Start another run");
    await button.click();
    await receipt(3);
    await waitForProvider(state, "Start another run");
    await expect(status(parent.id)).toHaveAttribute("data-status", "busy");
    await expect(button).toHaveAccessibleName("Stop");
    await expect(stop(page)).toBeEnabled();
    await stop(page).click();
    await expect.poll(() =>
      frames.sent.some(({ frame }) => frame.method === "session.abort")
    ).toBe(true);
    await state.release(held.gate);
    await expect(status(parent.id)).toHaveAttribute("data-status", "idle");
    const resumedReply = "Response after Stop";
    await state.queue([resumedReply]);
    await input.fill("Send after Stop worked");
    await expect(button).toBeEnabled();
    await activation();
    await receipt(4);
    await expect.poll(async () =>
      JSON.stringify(await messages(state, parent.id))
    )
      .toContain("Send after Stop worked");
    // The user header proves commitment, not completion. Keep the provider
    // lease alive until the post-Stop reply has actually arrived.
    await reply(state, page, parent.id, resumedReply);
  });
}
