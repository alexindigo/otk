// SPDX-License-Identifier: LGPL-3.0-only
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { expect } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { wheelViewport } from "../../pages/transcript.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
test.use({ profile: "contract-sessions-progress" });
test("progress.count-rate-eta-and-stalled-wait", {
  tag: ["@load", "@sessions", "@messages", "@transport", "@visual"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.clock.install();
  const { session } = await state.observe<{ session: { id: string } }>();
  await state.product("layout.patch", {
    rightCollapsed: false,
    rightView: "sessions",
  });
  await page.goto(`${state.url}/#/local/${session.id}`);
  // Initial transcript acquisition owns the pane while it is open. Close it
  // explicitly to inspect indexing; the next case proves page waits.
  await expect(page.locator(".otk-pane-hero").getByRole("status")).toHaveText(
    "Loading messages...",
  );
  await page.keyboard.press("Control+k");
  await page.locator('[data-command="session.close"]').click();
  const status = page.locator(".otk-shell-progress");
  await expect(status).toHaveText("Indexing sessions: 80 of 251");
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "succeed",
  });
  await page.clock.runFor(1100);
  await expect(status).toHaveText(
    "Indexing sessions: 83 of 251, about 1m left",
  );
  await expect(page.locator(".otk-shell-progress")).toHaveCount(1);
  await expect(
    page.getByText(/Local summaries|Crumb summaries|Summary pending/),
  ).toHaveCount(0);
  await expect(page.locator(".otk-session-digest-state")).toHaveText("Pending");
  const listStatus = page.locator(".otk-session-loading-slot").getByRole(
    "status",
  );
  await expect(listStatus).toHaveText("Loading sessions...");
  const rowBefore = await page.locator(".otk-session-row").first()
    .boundingBox();
  await expect(status).not.toContainText(
    /sessions\/s|reading page|crumb|summar/i,
  );
  for (
    const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
      "otk-light-stone",
      "stone",
    ]]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.screenshot({
      path: info.outputPath(`p5-${name}-eta-session.png`),
      fullPage: true,
    });
  }
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "succeed",
  });
  await page.clock.runFor(1100);
  await expect(status).toContainText("86 of 251");
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
  });
  await page.clock.setFixedTime(
    new Date(await page.evaluate(() => Date.now()) + 61000),
  );
  await page.clock.runFor(1100);
  for (
    const copy of [
      "No progress for",
      "waiting for the open session to load first",
      "86 of 251",
    ]
  ) {
    await expect(status).toContainText(copy);
  }
  // The shared human-duration owner promotes elapsed waits at 60 seconds.
  await expect(status).toContainText(/No progress for 1m/);
  await expect(listStatus).toHaveText(
    /Still loading sessions \(1m(?: \d+(?:\.\d+)?s)?\): waiting for opencode to respond/,
  );
  const rowHeld = await page.locator(".otk-session-row").first().boundingBox();
  expect(rowHeld?.y).toBe(rowBefore?.y);
  for (
    const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
      "otk-light-stone",
      "stone",
    ]]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.screenshot({
      path: info.outputPath(`p5-${name}-stalled.png`),
      fullPage: true,
    });
  }
  const geometry = await page.locator(".otk-progress-status").evaluateAll((
    nodes,
  ) =>
    nodes.map((node) => ({
      text: node.textContent,
      height: node.getBoundingClientRect().height,
      line: parseFloat(getComputedStyle(node).lineHeight),
      whiteSpace: getComputedStyle(node).whiteSpace,
    }))
  );
  expect(geometry.every((value) => value.whiteSpace === "nowrap")).toBe(true);
  await info.attach("progress-geometry", {
    body: JSON.stringify(geometry),
    contentType: "application/json",
  });
  // Long stalls belong to held indexing/page work, not a permission lifetime.
  await page.clock.setFixedTime(
    new Date(await page.evaluate(() => Date.now()) + 12 * 86400_000),
  );
  await page.clock.runFor(1100);
  await expect(status).toContainText("No progress for 12d");
  await expect(listStatus).toHaveText(
    /Still loading sessions \(12d(?: \d+(?:\.\d+)?[hms]){0,2}\): waiting for opencode to respond/,
  );
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "release",
  });
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(page.getByText("Core transcript", { exact: true }))
    .toBeVisible();
  await expect(listStatus).toHaveCount(0);
  await expect(status).not.toContainText(/loading messages/i);
  expect((await page.locator(".otk-session-row").first().boundingBox())?.y)
    .toBe(rowBefore?.y);
});

test(
  "progress.boundary-page-paints-before-metadata-and-completes-without-row-movement",
  {
    tag: ["@load", "@sessions", "@messages", "@transport", "@visual"],
  },
  async ({ isolatedState: state, page }, info) => {
    const wire: unknown[] = [];
    page.on("websocket", (socket) => {
      socket.on("framereceived", (frame) => {
        const value = parseWsTestFrame(frame.payload);
        if (value.t === "load.chunk") wire.push(value);
      });
      socket.on("framesent", (frame) => {
        const value = parseWsTestFrame(frame.payload);
        if (
          value.t === "view" ||
          value.t === "request" && value.method === "session.messages"
        ) wire.push(value);
      });
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.clock.install();
    const { session } = await state.observe<{ session: { id: string } }>();
    await state.product("layout.patch", {
      rightCollapsed: false,
      rightView: "sessions",
    });
    await page.goto(`${state.url}/#/local/${session.id}`);
    const pane = page.locator(".otk-session-view");
    const hero = pane.locator(".otk-pane-hero");
    const initial = hero.getByRole("status");
    await expect(hero).toHaveAttribute("data-signal", "loading");
    await expect(initial).toHaveText("Loading messages...");
    await expect(page.locator(".otk-shell-progress")).toHaveText("");
    await expect(pane.locator(".otk-message-flow").getByRole("status"))
      .toHaveCount(0);
    const dock = pane.locator(".otk-composer-dock");
    const bottom = () =>
      dock.evaluate((el) => el.getBoundingClientRect().bottom);
    const docked = await bottom();
    const left = (selector: string) =>
      pane.locator(selector).evaluate((el) => el.getBoundingClientRect().left);
    expect(Math.abs(
      await left(".otk-pane-hero-context") - await left(".otk-composer-target"),
    )).toBeLessThanOrEqual(1);
    const fresh = await page.evaluateHandle(() => {
      let empty = false;
      const sample = () => {
        empty ||= !!document.querySelector(".otk-session-view.is-empty");
        return requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return () => empty;
    });
    await page.clock.runFor(18000);
    await expect(initial)
      .toHaveText(/Loading messages\.\.\. \d+(?:\.\d+)?s/);
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "thaw",
    });
    await expect(page.getByText("Core transcript", { exact: true }))
      .toBeVisible();
    await expect(hero).toHaveCount(0);
    expect(await fresh.evaluate((seen) => seen())).toBe(false);
    expect(Math.abs(await bottom() - docked)).toBeLessThanOrEqual(1);
    await info.attach("q5-boundary-wire", {
      body: JSON.stringify(wire),
      contentType: "application/json",
    });
    const status = page.locator(".otk-shell-progress");
    await expect(status).toHaveText("Loading history");
    const row = page.locator(".otk-session-row").first();
    const before = await row.boundingBox();
    const bodyBefore = await page.getByText("Core transcript", { exact: true })
      .boundingBox();
    await page.clock.setFixedTime(
      new Date(await page.evaluate(() => Date.now()) + 61000),
    );
    await page.clock.runFor(1100);
    await expect(status).toHaveText(
      /Still loading history \(1m(?: \d+(?:\.\d+)?s)?\): waiting for opencode to respond/,
    );
    await expect(page.locator(".otk-session-loading-row")).toContainText(
      /Still loading sessions/,
    );
    await expect(status).toHaveCount(1);
    for (
      const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
        "otk-light-stone",
        "stone",
      ]]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`q5-${name}-boundary-wait.png`),
        fullPage: true,
      });
    }
    await page.clock.setFixedTime(
      new Date(await page.evaluate(() => Date.now()) + 12 * 86400_000),
    );
    await page.clock.runFor(1100);
    await expect(status).toHaveText(
      /Still loading history \(12d(?: \d+(?:\.\d+)?[hms]){0,2}\): waiting for opencode to respond/,
    );
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
    });
    await expect(page.locator(".otk-session-loading-row")).toHaveCount(0);
    await expect(status).not.toContainText(/loading (messages|history)/i);
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "freeze",
    });
    await expect(status).toHaveText("");
    expect((await row.boundingBox())?.y).toBe(before?.y);
    expect(
      (await page.getByText("Core transcript", { exact: true }).boundingBox())
        ?.y,
    ).toBe(bodyBefore?.y);
  },
);

test.describe("top-edge transcript progress", () => {
  test.use({ profile: "contract-messages-window" });
  test("progress.open-session-shows-page-loading-without-background-indexing", {
    tag: ["@load", "@sessions", "@messages", "@transport"],
  }, async ({ isolatedState: state, page }) => {
    const socket = await wire(page);
    const id = "tstv1-otk";
    await openSession(state, page, id);
    const viewport = page.locator(".otk-messages");
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(400);
    const status = page.locator(".otk-shell-progress");
    const { directory } = await state.product("session.get", { sessionID: id });
    const now = await page.evaluate(() => Date.now());
    socket.fault({
      t: "digest.progress",
      values: [undefined, directory].map((directory) => ({
        directory,
        generation: "paging-index-progress",
        phase: "summaries",
        eligible: 251,
        completed: 80,
        queued: 171,
        chunks: 1,
        messages: 80,
        activeMs: 0,
        started: now,
        advanced: now,
      })),
    });
    await expect(status).toHaveText("");

    socket.hold((frame, request) =>
      request?.method === "session.messages" &&
      request.params?.sessionID === id && !!request.params.before &&
      (frame.t === "load.chunk" || frame.t === "request.result")
    );
    await wheelViewport(viewport, -100000, undefined, "top");
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop))
      .toBeLessThanOrEqual(1);
    await expect.poll(() =>
      socket.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    await expect(status).toHaveText("Loading earlier messages...");

    socket.release();
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(1);
    await expect(status).toHaveText("");
  });
});
