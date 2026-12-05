// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import type { wire } from "../../fixtures/wire.ts";
import { messages, reply } from "../../pages/composer.ts";

export async function expectForwardedPromptHandoff(
  state: TestState,
  page: Page,
  frames: Awaited<ReturnType<typeof wire>>,
  sessionID: string,
  messageID: string,
  text: string,
  answer: string,
) {
  const entry = page.locator(`[data-message="${messageID}"][data-role="user"]`);
  const browserOwnsPrompt = () =>
    page.evaluate(
      (id) =>
        Object.entries(sessionStorage).some(([key, value]) =>
          key.startsWith("otk.reload.v1:") &&
          key.includes('/input/["prompts",') &&
          value.includes(JSON.stringify(["value", id]))
        ),
      messageID,
    );
  const exactStatus = () =>
    frames.held.findIndex(({ frame, request }) =>
      frame.t === "request.result" &&
      request?.method === "session.outbox.status" &&
      request.params?.sessionID === sessionID &&
      request.params.messageID === messageID
    );
  await expect.poll(exactStatus).toBeGreaterThanOrEqual(0);
  await expect(entry).toContainText(text);
  expect(await browserOwnsPrompt()).toBe(true);
  const node = await entry.elementHandle();
  const [status] = frames.held.splice(exactStatus(), 1);
  expect(status.frame.outcome).toMatchObject({
    ok: true,
    result: { state: "forwarded" },
  });
  status.deliver();
  await expect.poll(browserOwnsPrompt).toBe(false);
  // D116/D117: body custody is keyed by the prompt ID, not the old RPC key.
  // The status must not remove its projection while native history is parked.
  await expect(entry).toContainText(text);
  expect(await entry.evaluate((row, before) => row === before, node)).toBe(
    true,
  );
  frames.release();
  await reply(state, page, sessionID, answer);
  await expect(entry).toHaveAttribute("data-send-state", "committed");
  await expect(entry).toHaveCount(1);
  expect(await entry.evaluate((row, before) => row === before, node)).toBe(
    true,
  );
  const native = (await messages(state, sessionID)).filter(({ info, parts }) =>
    info.role === "user" && parts.some((part) => part.text === text)
  );
  expect(native.map(({ info }) => info.id)).toEqual([messageID]);
}
