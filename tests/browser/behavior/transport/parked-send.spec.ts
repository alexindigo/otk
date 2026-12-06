// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
// Prompt ledger (landing 1): no bare "Queued"; the bubble names its reason,
// or that OTK has it.
import {
  messages,
  prompt,
  sendPrompt,
  waitingLabel,
} from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";

test.use({ profile: "transport-parked-send" });
// Addendum 7 moves the hold from the browser preflight to server forwarding.
// The parked-requests integration tests still exercise a parked RPC read.
const heldLabel = new RegExp(`${waitingLabel.source}|^Received by OTK`);

test("transport.reconnect-settles-a-send-with-held-forward-check", {
  tag: ["@transport", "@sessions", "@messages"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Parked Send",
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  await expect.poll(() =>
    frames.received.some((frame) =>
      frame.t === "harness" && frame.state === "connected"
    )
  ).toBe(true);
  const socket = frames.connections();
  const sentAt = frames.sent.length;
  const sent = (method: string) =>
    frames.sent.slice(sentAt).map(({ frame }) => frame).filter((frame) =>
      frame.method === method
    );
  const control = (action: "hold" | "thaw" | "disconnect") =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      action,
      sessionID: session.id.replace(/^opcv[12]-/, ""),
    });
  const text = "Keep this exact Send across reconnect";
  await state.queue(["The parked Send arrived once."]);
  await prompt(page).fill(text);
  await control("hold");
  const outageFrames = frames.received.length;
  const queued = page.locator("[data-role=user]").filter({ hasText: text });
  let messageID: string | null;
  try {
    await sendPrompt(page);
    await expect(queued.getByText(heldLabel)).toBeVisible();
    messageID = await queued.getAttribute("data-message");
    await expectPrompt(page, "");
    expect(
      sent("session.get").filter((frame) => frame.params?.purpose === "send"),
    ).toEqual([]);
    await expect.poll(async () =>
      (await state.observe<
        { transport: { entered: boolean; reads: number } }
      >())
        .transport
    ).toMatchObject({ entered: true, reads: 1 });
    await control("disconnect");
    await expect.poll(() =>
      frames.received.slice(outageFrames).some((frame) =>
        frame.t === "harness" && frame.state === "reconnecting"
      )
    ).toBe(true);
    await expect(queued.getByText(heldLabel)).toBeVisible();
    expect(await messages(state, session.id)).toEqual([]);
    expect(sent("session.prompt")).toHaveLength(0);
  } finally {
    await control("thaw");
  }
  await expect.poll(() => {
    const events = frames.received.slice(outageFrames);
    const down = events.findIndex((frame) =>
      frame.t === "harness" && frame.state === "reconnecting"
    );
    return down >= 0 &&
      events.slice(down + 1).some((frame) =>
        frame.t === "harness" && frame.state === "connected"
      );
  }).toBe(true);
  await expect(page.locator("[data-role=assistant] .otk-text")).toContainText(
    "The parked Send arrived once.",
    { timeout: 30000 },
  );
  await expect(
    page.locator(".otk-send-meta").getByText("Sending", { exact: true }),
  ).toHaveCount(0);
  await expectPrompt(page, "");
  expect(sent("session.prompt")).toHaveLength(0);
  const enqueues = sent("session.outbox.enqueue");
  expect(enqueues).toHaveLength(1);
  const promptKey = enqueues[0].ref!.key;
  expect(
    frames.received.filter((frame) =>
      frame.t === "request.result" && frame.ref?.key === promptKey &&
      (frame.outcome as { ok: boolean }).ok
    ),
  ).toHaveLength(1);
  expect(
    (await messages(state, session.id)).filter(({ info }) =>
      info.role === "user"
    ).map(({ info }) => info.id),
  ).toEqual([messageID]);
  expect(frames.connections()).toEqual(socket);
});
