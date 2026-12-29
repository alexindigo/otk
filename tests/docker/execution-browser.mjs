// SPDX-License-Identifier: LGPL-3.0-only
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseWsTestFrame } from "../support/ws-frame.ts";

const { chromium, expect } = createRequire(
  new URL("../browser/package.json", import.meta.url),
)("@playwright/test");
const [url, existing, taskID, template, projectID, inherited, templateLabel] =
  process.argv
    .slice(2);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    colorScheme: "dark",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const ownerInComposer = (kind) =>
    page.locator(`.otk-prompt [data-owner-kind=${kind}]`);
  const ownerInSessions = (session, kind) =>
    page.locator(
      `[data-session=${JSON.stringify(session)}] [data-owner-kind=${kind}]`,
    );
  const capture = async (name) => {
    if (!process.env.OTK_MH17_SHOTS) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(process.env.OTK_MH17_SHOTS, name) });
  };
  let ref, result, release;
  await page.routeWebSocket("**/ws", (client) => {
    const server = client.connectToServer();
    client.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "request" && frame.method === "tasks.createSession") {
        assert.equal(ref, undefined, "The browser must send one fenced create");
        assert.deepEqual(frame.params, {
          taskID,
          waitFor: {
            mode: "container",
            scope: { kind: "project", id: projectID },
            template,
          },
        });
        ref = frame.ref.key;
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "request.result" && frame.ref.key === ref) {
        result = frame;
        release = () => client.send(message);
      } else client.send(message);
    });
  });
  await page.goto(`${url}/#/local/${inherited}`);
  const defaultOwner = ownerInComposer("container-default");
  await expect(defaultOwner).toBeVisible();
  await expect(defaultOwner.locator('[data-connection-state="connected"]'))
    .toBeVisible();
  await expect(ownerInSessions(inherited, "container-default")).toBeVisible();
  await expect(page.getByText("right-finished", { exact: true })).toBeVisible();
  await page.goto(`${url}/#/local/${existing}`);
  const open = page.getByRole("button", {
    name: "New session in this task",
    exact: true,
  });
  await open.click();
  const pane = page.getByRole("region", { name: "New session", exact: true });
  // 2.260 names the instance by its scope and recorded template.
  const projectInstance = `project: ${templateLabel}`;
  await expect(
    pane.getByText(`Starting ${projectInstance}...`, { exact: true }),
  ).toBeVisible();
  await expect(pane.getByRole("button", { name: "Send", exact: true }))
    .toBeDisabled();
  await expect(
    page.locator(
      '[data-task-member][aria-current="true"] [data-connection-state=connecting]',
    ),
  ).toBeVisible();
  // D107 renders the pending title through the shared Crumb.
  const waitingTitle = page.locator(
    '[data-task-member][aria-current="true"] .otk-crumb-title',
  );
  await expect(waitingTitle).toBeVisible();
  await expect(waitingTitle).toHaveText("New session");
  await expect.poll(() =>
    waitingTitle.evaluate((el) => el.scrollWidth - el.clientWidth)
  ).toBeLessThanOrEqual(0);
  await capture("waiting-container-dark.png");
  const pendingText = "Review this after the container starts.";
  await pane.getByRole("textbox", { name: "Prompt", exact: true }).click();
  await page.keyboard.insertText(pendingText);
  await expect(pane.locator("[data-prompt-run]")).toHaveText(pendingText);
  await expect.poll(() => !!release, { timeout: 120_000 }).toBe(true);
  assert.equal(result.outcome.ok, true, JSON.stringify(result.outcome));
  const { session } = result.outcome.result;
  assert.ok(session.owner && session.owner !== "host");
  assert.equal(session.ownerKind, "container-custom");
  await page.evaluate(() => {
    globalThis.mh17Green = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector(".otk-waiting-session [data-state=found]")) {
        globalThis.mh17Green = true;
        observer.disconnect();
      }
    });
    observer.observe(document.body, {
      attributes: true,
      childList: true,
      subtree: true,
    });
  });
  release();
  await expect(page).toHaveURL(new RegExp(`${session.id}$`));
  await expect(pane).toHaveCount(0);
  await expect(page.locator(".otk-prompt [data-prompt-run]")).toHaveText(
    pendingText,
  );
  assert.equal(await page.evaluate(() => globalThis.mh17Green), true);
  const owner = ownerInComposer("container-custom");
  await expect(owner).toBeVisible();
  await expect(owner.locator('[data-connection-state="connected"]'))
    .toBeVisible();
  await expect(ownerInSessions(session.id, "container-custom")).toBeVisible();
  // The placement roster can publish before the native model catalog has
  // populated the leading controls. Drive the settled composer, not an
  // intermediate pointer position that the incoming variant can occupy.
  await expect(page.locator('.otk-prompt [aria-description^="Model variant"]'))
    .toBeVisible();
  await owner.hover();
  const help = page.getByRole("tooltip");
  await expect(help.locator(".otk-help-facts > *")).toHaveText([
    projectInstance,
    "Running, 1 session",
    "Set in this project (custom; program Right runs in a container)",
  ]);
  await capture("owner-container-dark.png");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Collapse right panel", exact: true })
    .click();
  await page.locator(".otk-settings-entry").click();
  const programs = page.getByRole("region", { name: "Programs", exact: true });
  const programTable = programs.getByRole("table", { name: "Programs" });
  await expect(
    programTable.getByRole("columnheader", { name: "Container", exact: true }),
  ).toBeVisible();
  const projectRow = programTable.getByRole("row").filter({
    hasText: "Set in the project",
  });
  await expect(projectRow).toHaveCount(1);
  await expect(projectRow.getByText("Running", { exact: true })).toBeVisible();
  await programs.evaluate((node) => node.scrollIntoView({ block: "start" }));
  await capture("programs-container-dark.png");
  await projectRow.getByRole("button", {
    name: "Project settings",
    exact: true,
  }).click();
  const execution = page.getByRole("region", {
    name: "Execution",
    exact: true,
  });
  await expect(execution.getByRole("rowheader")).toHaveText([
    "This project",
    "Program Right",
  ]);
  await expect(
    execution.getByText("Overridden by this project", { exact: true }),
  ).toBeVisible();
  await expect(
    execution.getByRole("button", { name: "Save execution", exact: true }),
  ).toBeDisabled();
  await capture("execution-container-dark.png");
  await page.getByRole("dialog").getByRole("button", { name: /^Close / })
    .click();
  const runningProgram = programTable.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "Right", exact: true }),
  });
  await runningProgram.getByRole("button", { name: "Stop", exact: true })
    .click();
  await expect(runningProgram.getByText("Stopped", { exact: true }))
    .toBeVisible();
  await page.goto(`${url}/#/local/${inherited}`);
  await expect(page.getByText("right-finished", { exact: true })).toBeVisible();
  await expect(defaultOwner.locator('[data-connection-state="disconnected"]'))
    .toBeVisible();
  const stopNotice = page.locator(".otk-execution-notice");
  await expect(stopNotice).toContainText("Its history is kept here.");
  await expect(
    page.locator(".otk-prompt").getByRole("button", {
      name: "Send",
      exact: true,
    }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Open right panel", exact: true })
    .click();
  await expect(
    ownerInSessions(inherited, "container-default").locator(
      '[data-connection-state="disconnected"]',
    ),
  ).toBeVisible();
  await stopNotice.getByRole("button", { name: "Start", exact: true }).click();
  await expect(defaultOwner.locator('[data-connection-state="connected"]'))
    .toBeVisible({ timeout: 60_000 });
  await expect(stopNotice).toHaveCount(0);
  await expect(page.getByText("right-finished", { exact: true })).toBeVisible();
  assert.deepEqual(
    errors,
    [],
    "Waiting transition must not throw browser exceptions",
  );
} finally {
  await browser.close();
}
