// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt, sendPrompt } from "../../pages/composer.ts";
import { expectPrompt } from "../../support/prompt.ts";

test.use({ profile: "transport-parked-send" });
test("transport.reconnect-settles-a-send-with-parked-preflight", {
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
  let key: string;
  try {
    await sendPrompt(page);
    await expect.poll(() =>
      sent("session.get").find((frame) => frame.params?.purpose === "send")?.ref
        ?.key
    ).toBeTruthy();
    key = sent("session.get").find((frame) =>
      frame.params?.purpose === "send"
    )!.ref!.key;
    await expect.poll(async () =>
      (await state.observe<
        { transport: { entered: boolean; reads: number } }
      >())
        .transport
    ).toMatchObject({ entered: true, reads: 1 });
    await control("disconnect");
    await expect.poll(
      () =>
        frames.received.some((frame) =>
          frame.t === "request.progress" && frame.ref?.key === key &&
          (frame.progress as { code: string }).code === "backend-unavailable"
        ),
      { timeout: 30_000 },
    ).toBe(true);
    await expect(
      page.locator(".otk-send-meta").getByText("Sending", { exact: true }),
    ).toBeVisible();
    expect(sent("session.prompt")).toHaveLength(0);
    console.info(
      "Witness: native GET held, original Send preflight parked",
      key,
    );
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
  console.info("Witness: native reconnected on the original socket", key);
  await expect.poll(() =>
    frames.received.filter((frame) =>
      frame.t === "request.result" && frame.ref?.key === key &&
      (frame.outcome as { ok: boolean }).ok
    ).length
  ).toBe(1);
  await expect(page.locator("[data-role=assistant] .otk-text")).toContainText(
    "The parked Send arrived once.",
    { timeout: 30000 },
  );
  await expect(
    page.locator(".otk-send-meta").getByText("Sending", { exact: true }),
  ).toHaveCount(0);
  await expectPrompt(page, "");
  // Packet 1 keeps the parked legacy preflight here, then enqueues the prompt.
  expect(sent("session.prompt")).toHaveLength(0);
  expect(sent("session.outbox.enqueue")).toHaveLength(1);
  const promptKey = sent("session.outbox.enqueue")[0].ref!.key;
  expect(
    frames.received.filter((frame) =>
      frame.t === "request.result" && frame.ref?.key === promptKey &&
      (frame.outcome as { ok: boolean }).ok
    ),
  ).toHaveLength(1);
  expect(frames.connections()).toEqual(socket);
});
