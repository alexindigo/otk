// SPDX-License-Identifier: LGPL-3.0-only
import type { LoadChunk } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";

test.use({ profile: "messages-tools" });

test("messages.superseded-read-resolves-without-notice", {
  tag: ["@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const text = "The current transcript still loads";
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Transcript race",
    messages: [{ parts: [{ type: "text", text }] }],
  });
  const socket = await wire(page);
  await page.addInitScript(() => {
    const errors: string[] = [];
    Object.defineProperty(window, "transcriptRaceErrors", { value: errors });
    const selector = '[data-note][data-kind="error"], .otk-session-error';
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof Element)) continue;
          if (node.matches(selector) || node.querySelector(selector)) {
            errors.push(node.textContent ?? "Transcript error");
          }
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
  socket.hold((frame, request) =>
    request?.method === "session.messages" &&
    request.params?.sessionID === session.id &&
    request.params.before === undefined &&
    (frame.t === "load.chunk" || frame.t === "request.result")
  );
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect.poll(() => {
    const first = socket.held.find(({ frame }) => frame.t === "request.result");
    return !!first && socket.held.some(function holdsBody({ frame, request }) {
      if (frame.t !== "load.chunk" || request !== first.request) return false;
      const data = frame.data as LoadChunk["data"];
      return data.kind === "message-page" && data.page !== null;
    });
  }).toBe(true);
  const first = socket.held.find(({ frame }) => frame.t === "request.result")!;
  const real = (first.frame.outcome as {
    result: {
      clock: unknown;
      session: { owner: string };
      version: unknown;
    };
  }).result;
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await expect(transcript.getByText(text, { exact: true })).toHaveCount(0);
  socket.fault({
    t: "transcript.invalidated",
    sessionID: "tstv1-some-other-session",
    instanceID: "another-instance",
    version: { generation: 999, revision: 0 },
  });
  // Deliver a controlled non-failure for the real in-flight request, then let
  // the replacement read reach the real adapter. The original bytes stay held.
  socket.held.splice(0);
  socket.release();
  socket.fault({
    ...first.frame,
    outcome: {
      ok: true,
      result: {
        kind: "superseded",
        owner: { sessionID: session.id, instanceID: real.session.owner },
        version: real.version,
        clock: real.clock,
      },
    },
  });
  await expect(transcript.getByText(text, { exact: true })).toBeVisible();
  const requests = socket.sent.filter(({ frame }) =>
    frame.method === "session.messages" &&
    frame.params?.sessionID === session.id && frame.params.before === undefined
  );
  expect(requests).toHaveLength(2);
  await expect(
    page.locator('[data-note][data-kind="error"], .otk-session-error'),
  ).toHaveCount(0);
  await expect(page.getByText("Loading messages failed", { exact: true }))
    .toHaveCount(0);
  await expect(
    page.getByText("Messages changed. Refresh messages before continuing.", {
      exact: true,
    }),
  ).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "transcriptRaceErrors")))
    .toEqual([]);
});
