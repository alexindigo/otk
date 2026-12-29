// SPDX-License-Identifier: LGPL-3.0-only
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { parseWsTestFrame } from "../support/ws-frame.ts";

const { chromium, expect } = createRequire(
  new URL("../browser/package.json", import.meta.url),
)("@playwright/test");
const [url, sessionID, messageID, text] = process.argv.slice(2);

function observeMessageLoads(page) {
  const requests = new Set();
  const held = [];
  const live = [];
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/api/ws") return;
    socket.on("framesent", ({ payload }) => {
      const frame = parseWsTestFrame(payload);
      if (
        frame.t === "request" && frame.method === "session.messages" &&
        frame.params.sessionID === sessionID &&
        frame.params.before === undefined
      ) requests.add(frame.ref.key);
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = parseWsTestFrame(payload);
      if (
        frame.t === "load.chunk" && requests.has(frame.request.key) &&
        frame.load.scope.kind === "session-messages" &&
        frame.load.scope.sessionID === sessionID &&
        frame.data.kind === "message-page"
      ) {
        if (frame.data.page) live.push(frame.request.key);
        if (
          frame.data.page === null && frame.data.held &&
          frame.load.revision === 0
        ) {
          const message = frame.data.held.items.find(({ id }) =>
            id === messageID
          );
          held.push({ key: frame.request.key, message });
        }
      }
      if (
        frame.t === "request.result" && requests.has(frame.ref.key) &&
        frame.outcome?.ok && Array.isArray(frame.outcome.result?.items)
      ) {
        live.push(frame.ref.key);
      }
    });
  });
  return { requests, held, live };
}

const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const { requests, held, live } = observeMessageLoads(page);
  try {
    await page.goto(`${url}/#/local/${sessionID}`, { timeout: 30_000 });
    await expect.poll(() => held.length, { timeout: 20_000 }).toBeGreaterThan(
      0,
    );
    const target = held.find(({ message }) => message?.role === "assistant");
    assert(target, "Revision-0 held page must contain the assistant message");
    await expect(page.locator(
      '.otk-prompt [data-owner-kind="container-default"] [data-connection-state="disconnected"]',
    )).toBeVisible({ timeout: 20_000 });
    const row = page.locator(
      `[data-message=${JSON.stringify(messageID)}][data-role="assistant"]`,
    );
    const exact = row.getByText(text, { exact: true });
    await expect(exact).toBeVisible({ timeout: 15_000 });
    assert.equal(await exact.textContent(), text);
    assert(
      target.message.parts.some((part) =>
        part.kind === "text" &&
        part.blocks?.some((block) =>
          block.b === "paragraph" && block.inline.length === 1 &&
          block.inline[0].i === "text" && block.inline[0].text === text
        )
      ),
      "Held chunk must contain the exact assistant tail as rendered text",
    );
  } finally {
    // Include any final protocol frames until the browser's socket closes.
    await context.close();
    console.log("owner-loss stopped browser", {
      sessionID,
      messageID,
      requests: [...requests],
      held: held.map(({ key, message }) => ({ key, parts: message?.parts })),
      live,
    });
    assert.deepEqual(
      live,
      [],
      "Stopped browser must not receive a live message page",
    );
  }
} finally {
  await browser.close();
}
