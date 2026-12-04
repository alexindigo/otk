// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";
import type { MessagePolicy } from "@otk/protocol";

test.use({ profile: "transport-page" });

test("messages.d122-turn-paints-on-reload-and-deletion-fences-native", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.product("session.create", {
    directory: state.directory,
    title: "Durable transcript window",
  });
  const nativeID = session.id.replace(/^opcv[12]-/, "");
  const command = (action: "hold" | "release") =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      action,
      sessionID: nativeID,
    });
  const reply = "Completed reply survives a cold browser.";
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await openSession(state, page, session.id);
  await state.queue([reply]);
  await prompt(page, "Run this turn through OTK");
  await expect(transcript.getByText(reply, { exact: true })).toBeVisible();
  await settledNativeReply(state, session.id, reply);
  await command("hold");
  try {
    await page.reload();
    await expect.poll(async () =>
      (await state.observe<{
        transport: { entered: boolean; holding: boolean };
      }>()).transport
    ).toMatchObject({ entered: true, holding: true });
    await expect(transcript.getByText(reply, { exact: true })).toBeVisible();
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    await state.product("session.delete", { sessionID: session.id });
    await expect(transcript.getByText(reply, { exact: true })).toHaveCount(0);
  } finally {
    await command("release");
  }
  await page.reload();
  await expect(transcript.getByText(reply, { exact: true })).toHaveCount(0);
});

test("messages.d122-offscreen-native-revert-does-not-seed-retired-rows", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const target = await state.product("session.create", {
    directory: state.directory,
    title: "Hold the offscreen transcript",
  });
  const other = await state.product("session.create", {
    directory: state.directory,
    title: "Switch away from the held transcript",
  });
  const nativeID = target.id.replace(/^opcv[12]-/, "");
  const capture = await wire(page);
  await page.clock.install();
  await openSession(state, page, target.id);
  const promptText = "Retire this prompt while unviewed";
  const answer = "The offscreen native change retires this reply.";
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  const unaffected = "The prior turn remains in the held window.";
  await state.queue([unaffected]);
  await prompt(page, "Keep the prior turn");
  await expect(transcript.getByText(unaffected, { exact: true })).toBeVisible();
  await settledNativeReply(state, target.id, unaffected);
  await state.queue([answer]);
  await prompt(page, promptText);
  await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
  const answerID = await settledNativeReply(state, target.id, answer);
  const rows = await state.native<{ info: { id: string; role: string } }[]>(
    `/session/${target.id}/message`,
  );
  const promptID = rows.filter(({ info }) =>
    info.role === "user"
  ).at(-1)!.info.id;
  const seen =
    capture.sent.filter(({ frame }) => frame.method === "sessions.seen").length;
  expect(seen).toBeGreaterThan(0);
  await openSession(state, page, other.id);
  const policy = capture.received.find((frame) => frame.t === "welcome")!
    .messages as MessagePolicy;
  await page.clock.fastForward(policy.coolms + 1);
  await expect.poll(() =>
    capture.sent.some(({ frame }) =>
      frame.t === "unsubscribe" && frame.sessionID === target.id
    )
  ).toBe(true);
  const since = capture.received.length;
  if (target.id.startsWith("opcv1-")) {
    await state.native(`/session/${target.id}/message/${answerID}`, "DELETE");
  } else {
    await state.native(`/session/${target.id}/revert`, "POST", {
      messageID: promptID,
    });
  }
  expect(
    capture.received.slice(since).filter((frame) =>
      frame.t === "content" && frame.sessionID === target.id
    ),
  ).toHaveLength(0);
  const command = (action: "hold" | "release") =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      action,
      sessionID: nativeID,
    });
  await command("hold");
  try {
    await page.evaluate(
      (hash) => history.replaceState(null, "", hash),
      `#/local/${target.id}`,
    );
    await page.reload();
    await expect.poll(async () =>
      (await state.observe<{
        transport: { entered: boolean; holding: boolean };
      }>()).transport
    ).toMatchObject({ entered: true, holding: true });
    await expect(transcript.getByText(unaffected, { exact: true }))
      .toBeVisible();
    await expect(transcript.getByText(answer, { exact: true })).toHaveCount(0);
  } finally {
    await command("release");
  }
});
