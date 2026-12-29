// SPDX-License-Identifier: LGPL-3.0-only
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseWsTestFrame } from "../support/ws-frame.ts";

const { chromium, expect } = createRequire(
  new URL("../browser/package.json", import.meta.url),
)("@playwright/test");
const [url, away, session, disconnected, project, instance] = process.argv
  .slice(2);
const prefix = "ACP first streamed line", tail = "ACP final streamed tail";
const unfinished = "ACP unfinished disconnect tail";

function pageRequest(frame, id) {
  return frame.method === "session.messages" && frame.params.sessionID === id;
}

function observe(page) {
  const sent = [], received = [];
  page.on("websocket", function watch(socket) {
    if (new URL(socket.url()).pathname !== "/api/ws") return;
    socket.on("framesent", function send({ payload }) {
      sent.push(parseWsTestFrame(payload));
    });
    socket.on("framereceived", function receive({ payload }) {
      received.push(parseWsTestFrame(payload));
    });
  });
  return { sent, received };
}

async function streamPrompt(page, wire, id, prompt) {
  await page.goto(`${url}/#/local/${id}`);
  const composer = page.locator(".otk-prompt").getByRole("textbox", {
    name: "Prompt",
    exact: true,
  });
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect.poll(function subscription() {
    return wire.sent.some(function subscribed(frame) {
      return frame.t === "subscribe" && frame.sessionID === id;
    });
  }).toBe(true);
  await expect.poll(function acquired() {
    const keys = new Set(
      wire.sent.filter(function initial(frame) {
        return pageRequest(frame, id);
      }).map(function ref(frame) {
        return frame.ref.key;
      }),
    );
    return wire.received.some(function complete(frame) {
      return frame.t === "request.result" && keys.has(frame.ref?.key) &&
        frame.outcome?.ok;
    });
  }, { timeout: 20_000 }).toBe(true);
  await composer.fill(prompt);
  const sent = wire.sent.length;
  await page.getByRole("button", { name: "Send", exact: true }).click({
    timeout: 20_000,
  });
  await expect(page.getByText(prefix, { exact: false }).last()).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText(tail, { exact: false })).toHaveCount(0);
  assert(
    !wire.sent.slice(sent).some(function reread(frame) {
      return pageRequest(frame, id);
    }),
    "streamed prefix appeared without a new page read",
  );
  if (id === disconnected) {
    // The fixture sent the line and unterminated tail in the same chunk.
    // The line buffer publishes only the newline-terminated prefix until exit.
    await expect(page.getByText(unfinished, { exact: false })).toHaveCount(0);
  }
  await writeFile(join(project, ".otk-acp-transcript-release"), "", {
    flag: "wx",
  });
}

const browser = await chromium.launch();
let wire;
let disconnectCut;
try {
  let page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  wire = observe(page);
  await streamPrompt(page, wire, session, "ACP fixture: stream and return");
  await expect(page.getByText(tail, { exact: false }).last()).toBeVisible({
    timeout: 20_000,
  });
  await page.goto(`${url}/#/local/${away}`);
  await expect(page.getByText(tail, { exact: false })).toHaveCount(0);
  await page.close();
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  wire = observe(page);
  await page.goto(`${url}/#/local/${session}`);
  await expect(page.getByText(tail, { exact: false }).last()).toBeVisible({
    timeout: 20_000,
  });
  await expect.poll(function retainedPage() {
    return wire.received.some(function held(frame) {
      return frame.t === "load.chunk" && frame.load.revision === 0 &&
        frame.load.scope.sessionID === session &&
        frame.data.kind === "message-page" && frame.data.page === null &&
        JSON.stringify(frame.data.held)?.includes(tail);
    });
  }, { timeout: 20_000 }).toBe(true);
  disconnectCut = wire.received.length;
  await streamPrompt(
    page,
    wire,
    disconnected,
    "ACP fixture: disconnect after prefix",
  );
  await expect.poll(function reconnecting() {
    return wire.received.some(function status(frame) {
      return frame.t === "harness" && frame.target?.id === instance &&
        frame.target?.status === "reconnecting";
    });
  }, { timeout: 20_000 }).toBe(true);
  await expect.poll(function recovering() {
    return wire.received.some(function recovery(frame) {
      return frame.t === "content" && frame.sessionID === disconnected &&
        frame.event.op === "stream.recovery" &&
        frame.event.state === "recovering";
    });
  }, { timeout: 20_000 }).toBe(true);
  const recoveryAt = wire.received.findIndex(function recovering(frame) {
    return frame.t === "content" && frame.sessionID === disconnected &&
      frame.event.op === "stream.recovery" &&
      frame.event.state === "recovering";
  });
  assert(
    wire.received.slice(disconnectCut, recoveryAt).some(
      function flushed(frame) {
        return frame.t === "content" && frame.sessionID === disconnected &&
          (frame.event.op === "part.upsert" ||
            frame.event.op === "part.blocks") &&
          !(frame.event.pending ?? frame.event.part?.pending) &&
          JSON.stringify(frame.event.blocks ?? frame.event.part?.blocks)
            ?.includes(
              unfinished,
            );
      },
    ),
    "peer loss committed the unfinished tail before recovery",
  );
  await expect(page.getByText(unfinished, { exact: false }).last()).toBeVisible(
    {
      timeout: 20_000,
    },
  );
  console.log(
    "ACP browser proof: live prefix before read; final tail; held revisit; reconnecting and recovering",
  );
} catch (error) {
  console.error(
    "ACP browser evidence",
    JSON.stringify({
      sent: wire?.sent.filter(function transcript(frame) {
        return [session, disconnected].includes(frame.params?.sessionID) ||
          [session, disconnected].includes(frame.sessionID);
      }),
      received: wire?.received.filter(function transcript(frame) {
        return [session, disconnected].includes(frame.sessionID) ||
          frame.target?.id === instance;
      }).slice(-24),
    }),
  );
  throw error;
} finally {
  await browser.close();
}
