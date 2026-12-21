// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { send } from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { messages, prompt, reply } from "../../pages/composer.ts";

test.use({ profile: "isolated" });
test(
  "composer.pending-read-restarts-with-fresh-window-before-send-without-tab-reload",
  {
    tag: ["@composer", "@messages", "@transport", "@isolated"],
  },
  async ({ isolatedState: state, page }, info) => {
    test.setTimeout(90_000);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Read window across deployment",
    });
    const frames = await wire(page);
    let navigations = 0;
    page.on("framenavigated", () => navigations++);
    await openSession(state, page, session.id);
    const firstAnswer = "The first prompt establishes a durable window.";
    const running = await state.queue([firstAnswer], "held");
    await prompt(page).fill("First prompt before deployment");
    await send(page).click();
    await expect.poll(async () =>
      (await state.observe<{ active: number }>()).active
    ).toBe(1);
    await expect(page.locator(`[data-session="${session.id}"]`))
      .toHaveAttribute("data-status", "busy");
    const oldWindow =
      (frames.sent.find(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      )!.frame
        .ref as unknown as { window: string }).window;
    frames.hold((frame, request) =>
      frame.t === "request.result" &&
      request?.method === "session.outbox.enqueue"
    );
    const answer = "The captured send survives the restarted read.";
    const text = "Retained draft while a pre-send read crosses deployment";
    await state.queue([answer]);
    await prompt(page).fill(text);
    await send(page).click();
    await expect.poll(() =>
      frames.held.filter(({ request }) =>
        request?.method === "session.outbox.enqueue"
      )
        .length
    ).toBeGreaterThan(0);
    const messageID = frames.held.find(({ request }) =>
      request?.method === "session.outbox.enqueue"
    )!.request!.params!.messageID as string;
    const status = () =>
      state.product("session.outbox.status", {
        sessionID: session.id,
        messageID,
      });
    // Addenda 1 and 7: separate durable queue recovery from an ambiguous
    // native POST. The running turn keeps this row unstarted at restart.
    await expect.poll(status).toMatchObject({ state: "queued" });
    const before = navigations;
    // The old socket's undelivered reply is lost, as on a real process restart.
    frames.held.splice(0);
    frames.hold(() => false);
    let released = false;
    try {
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });
      await expect.poll(() =>
        frames.received.filter((frame) => frame.t === "welcome").length
      ).toBeGreaterThanOrEqual(2);
      await expectPrompt(prompt(page), "");
      await expect.poll(status).toMatchObject({ state: "queued" });
      await expect(page.locator(`[data-message="${messageID}"]`))
        .toContainText(text);
      await state.release(running.gate);
      released = true;
      await reply(state, page, session.id, answer);
      await expect(page.getByText(firstAnswer, { exact: true })).toBeAttached();
      await expect(
        page.getByText(answer, { exact: true }),
      ).toBeInViewport();
      const fresh = frames.received.filter((frame) => frame.t === "welcome").at(
        -1,
      )!.requests as { window: { id: string } };
      expect(fresh.window.id).not.toBe(oldWindow);
      // Addendum 7: the prompt has already crossed durable admission. A new
      // request window must settle that exact ID, never enqueue a replacement.
      const requests = frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      );
      expect(new Set(requests.map(({ frame }) => frame.params?.messageID)).size)
        .toBe(2);
      expect(
        requests.filter(({ frame }) => frame.params?.messageID === messageID),
      ).toHaveLength(1);
      expect(
        (await messages(state, session.id)).filter(({ info }) =>
          info.id === messageID
        ),
      ).toHaveLength(1);
      await state.queue(["External content after deployment remains live."]);
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "External prompt after deployment" }],
      });
      await reply(
        state,
        page,
        session.id,
        "External content after deployment remains live.",
      );
      expect(navigations).toBe(before);
    } finally {
      if (!released) await state.release(running.gate);
      await info.attach("restart-request-boundaries", {
        body: JSON.stringify({
          sent: frames.sent.map(({ frame }) => ({
            t: frame.t,
            method: frame.method,
            ref: frame.ref,
          })),
          received: frames.received.filter((frame) =>
            ["welcome", "request.rejected"].includes(frame.t)
          ).map((frame) => ({
            t: frame.t,
            ref: frame.ref,
            error: frame.error,
            requests: frame.requests,
          })),
        }),
        contentType: "application/json",
      });
    }
  },
);
