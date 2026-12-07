// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import type { wire } from "../../fixtures/wire.ts";
import { messages, reply } from "../../pages/composer.ts";
import { reloadOutboxProbeIndex } from "./reload-probe.ts";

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
  const exactReconcile = () =>
    frames.held.findIndex(({ frame, request }) =>
      reloadOutboxProbeIndex(frame, request, sessionID, messageID) >= 0
    );
  await expect.poll(exactReconcile).toBeGreaterThanOrEqual(0);
  await expect(entry).toContainText(text);
  expect(await browserOwnsPrompt()).toBe(true);
  const node = await entry.elementHandle();
  const [receipt] = frames.held.splice(exactReconcile(), 1);
  const index = reloadOutboxProbeIndex(
    receipt.frame,
    receipt.request,
    sessionID,
    messageID,
  );
  const outcome = receipt.frame.outcome as { ok: boolean; result?: unknown[] };
  expect(outcome.ok).toBe(true);
  expect(outcome.result?.[index]).toMatchObject({ state: "settled" });
  receipt.deliver();
  await expect.poll(browserOwnsPrompt).toBe(false);
  // D116/D117: body custody is keyed by the prompt ID, not the old RPC key.
  // The receipt must not remove its projection while native history is parked.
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
