// SPDX-License-Identifier: LGPL-3.0-only
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { parseWsTestFrame } from "../support/ws-frame.ts";

const { chromium, expect } = createRequire(
  new URL("../browser/package.json", import.meta.url),
)("@playwright/test");
const [
  url,
  project,
  host,
  draft,
  readyFile,
  containerFile,
  deleteFile,
  deletedFile,
] = process.argv.slice(2);
async function readSignal(file) {
  let content;
  await expect.poll(async () => {
    content = await readFile(file, "utf8").catch((cause) => {
      if (cause.code !== "ENOENT") throw cause;
    });
    return !!content;
  }, { timeout: 120_000 }).toBe(true);
  return content;
}
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.on("pageerror", (error) => console.error(error.stack));
  const open = () =>
    page.locator(
      `.otk-project-row[data-project=${
        JSON.stringify(project)
      }] .otk-project-open`,
    );
  const notices = page.locator(".otk-toast-title").filter({
    hasText: /remembered session/i,
  });
  const composer = page.locator(".otk-prompt").getByRole("textbox", {
    name: "Prompt",
    exact: true,
  });
  const request = new Set(), locationWrites = [];
  let hold = false, release;
  await page.routeWebSocket("**/ws", (client) => {
    const server = client.connectToServer();
    client.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "request") {
        if (frame.method === "layout.location") {
          locationWrites.push(frame.params);
        }
        if (
          hold && frame.method === "navigation.default" &&
          frame.params.preferred === host
        ) request.add(frame.ref.key);
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "request.result" && request.delete(frame.ref.key)) {
        assert.equal(frame.outcome.result.destination, host);
        assert.equal(frame.outcome.result.remembered, "selected");
        release = () => client.send(message);
      } else client.send(message);
    });
  });
  await page.goto(`${url}/#/local/${host}`);
  await composer.fill(draft);
  await expect(composer).toHaveText(draft);
  await expect.poll(() =>
    locationWrites.some((entry) => entry.sessionID === host)
  ).toBe(true);
  await writeFile(readyFile, "ready\n", { flag: "wx" });
  const container = await readSignal(containerFile);
  hold = true;
  const past = locationWrites.length;
  await open().click();
  await expect.poll(() => !!release).toBe(true);
  await expect(page).toHaveURL(/#project\/local\//);
  await expect(composer).toHaveText(draft);
  await expect(notices).toHaveCount(0);
  assert.deepEqual(locationWrites.slice(past), []);
  hold = false;
  release();
  await expect(page).toHaveURL(new RegExp(`/${host}$`));
  await page.reload();
  await expect(composer).toHaveText(draft);
  await page.locator(`[data-session=${JSON.stringify(container)}]`).first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/${container}$`));
  await page.goBack();
  await expect(composer).toHaveText(draft);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/${container}$`));
  await page.goto(`${url}/#/local/${host}`);
  await expect(composer).toHaveText(draft);
  await expect(notices).toHaveCount(0);
  await page.goto("about:blank");
  await writeFile(deleteFile, "ready\n", { flag: "wx" });
  await readSignal(deletedFile);
  await page.goto(`${url}/#project/local/${encodeURIComponent(project)}`);
  await expect(page).toHaveURL(new RegExp(`/${container}$`));
  await expect(page.locator(".otk-toast")).toHaveCount(0);
} finally {
  await browser.close();
}
