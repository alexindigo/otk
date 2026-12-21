// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { messages, prompt, reply } from "../../pages/composer.ts";
import { deliveryNoticeAction } from "../../pages/delivery-notice.ts";
import { send } from "../../pages/primary-action.ts";
import { expectPrompt } from "../../support/prompt.ts";

test.use({ profile: "transport-interrupted-prompt" });

test("composer.interrupted-prompt-does-not-block-later-input", {
  tag: ["@composer", "@messages", "@transport", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { id: sessionID } = await state.native<{ id: string }>(
    "/session",
    "POST",
    { title: "Interrupted prompt custody" },
  );
  const v2 = state.controller.info!.version.startsWith("2.");
  const frames = await wire(page);
  await openSession(state, page, sessionID);
  function holdHandoff(action: "hold" | "release") {
    return state.controller.call("scenario", {
      lease: state.lease.lease,
      sessionID: sessionID.replace(/^opcv[12]-/, ""),
      action,
    });
  }
  async function posts() {
    const { transport } = await state.observe<{
      transport: { promptPosts: string[] };
    }>();
    return transport.promptPosts;
  }
  async function nativeIDs() {
    return (await messages(state, sessionID)).filter(({ info }) =>
      info.role === "user"
    ).map(({ info }) => info.id);
  }
  async function expectAbsent(messageID: string) {
    if (v2) {
      const inbox = await state.native<{ id: string }[]>(
        `/session/${sessionID}/inbox`,
      );
      expect(inbox.map(({ id }) => id)).not.toContain(messageID);
    }
    expect(await nativeIDs()).not.toContain(messageID);
  }
  const text = "Keep my interrupted input without sending it again.";
  await holdHandoff("hold");
  let messageID: string;
  try {
    await prompt(page).fill(text);
    await send(page).click();
    await expect.poll(posts).toHaveLength(1);
    messageID = (await posts())[0];
    expect(messageID).toMatch(/^msg_/);
    await expect.poll(() =>
      state.product("session.outbox.status", { sessionID, messageID })
    ).toMatchObject({ state: { phase: "handed", evidence: "in-flight" } });
    expect(
      frames.sent.find(({ frame }) => frame.method === "session.outbox.enqueue")
        ?.frame.params?.messageID,
    ).toBe(messageID);
    await expectAbsent(messageID);
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
  } finally {
    await holdHandoff("release");
  }

  await page.reload();
  const bubble = page.locator(`[data-message="${messageID}"]`);
  // Prompt ledger: an unknown delivery names its evidence.
  const uncertain = bubble.getByText(
    /^(Delivery not confirmed|Not found in opencode's history)/,
  );
  await expect(bubble).toContainText(text);
  await expect(uncertain).toBeVisible();
  await expectPrompt(prompt(page), "");
  await expectAbsent(messageID);

  // The independent prompt completes while the first exact ID is unresolved.
  const answer = "Later input arrived independently.";
  await state.queue([answer]);
  await prompt(page).fill(
    "Send this new input while the old send is unresolved.",
  );
  await send(page).click();
  await reply(state, page, sessionID, answer);
  await expect(uncertain).toBeVisible();
  const [, laterID] = await posts();
  expect(laterID).toMatch(/^msg_/);
  expect(laterID).not.toBe(messageID);

  if (v2) {
    await (await deliveryNoticeAction(bubble, "Check send")).click();
    await expect(bubble.getByText(/^Not sent/)).toBeVisible();
    // D116: confirmed absence is Not sent; Edit returns the same prompt.
    await (await deliveryNoticeAction(bubble, "Edit")).click();
  } else {
    // V1 has no durable inbox acknowledgement. Absence permits explicit
    // Recall or Send again under Addendum 1, not a definite Not sent verdict.
    await expect(bubble.getByText(/^Not found in opencode's history/))
      .toBeVisible();
    await bubble.getByRole("button", { name: "Recall", exact: true }).click();
  }
  await expectPrompt(prompt(page), text);
  await expect(bubble).toHaveCount(0);
  expect(await posts()).toEqual([messageID, laterID]);
  await expectAbsent(messageID);
  expect(await nativeIDs()).toEqual([laterID]);
});
