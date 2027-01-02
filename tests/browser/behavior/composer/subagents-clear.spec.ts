// SPDX-License-Identifier: LGPL-3.0-only
import { setTextSize } from "../../pages/text-size.ts";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

test.use({ profile: "contract-sessions-hierarchy" });

test("composer.subagents-clear-logs-a-browser-observation-failure", {
  tag: ["@composer", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const main = "tstv1-otk";
  const capture = await wire(page);
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Review helper results",
    sessions: [main],
  });
  await openSession(state, page, main);
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "helper-review",
  });
  await page.getByRole("button", { name: /^Subagents:.*4 finished/ }).click();
  // Settle the RPC but hold its authoritative inbox publication.
  capture.hold((frame) =>
    frame.t === "inbox.patch" || frame.t === "inbox.entities"
  );
  try {
    await page.evaluate(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => timeout(ms === 75_000 ? 500 : ms);
    });
    const diagnostic = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/operation-diagnostic" &&
      response.request().headers()["x-otk-operation"]?.startsWith(
        "subagents.clearFinished@",
      )
    );
    await page.getByRole("button", { name: "Clear finished", exact: true })
      .click();
    const failure = page.getByRole("alert", {
      name: /^Clear finished subagents failed/,
    });
    const toast = page.locator(".otk-toast").filter({ has: failure });
    await expect(failure).toBeVisible();
    await toast.getByRole("button", { name: "Details", exact: true }).click();
    const details = page.locator(".otk-toast-details");
    const reason = "The lamps did not update. Reload to see the current state.";
    await expect(details).toContainText(reason);
    expect((await diagnostic).status()).toBe(204);
    const diagnosticID = await details.locator("code").innerText();
    const pattern = new RegExp(
      `operation browser:subagents.clearFinished@[^ ]+ ${diagnosticID}:`,
    );
    await expect.poll(async () => {
      const root = state.controller.root;
      const paths = (await readdir(root, { recursive: true }))
        .filter((path) => /(?:sidecar|controller)[^/]*\.log$/.test(path));
      const logs = await Promise.all(
        paths.map((path) => readFile(join(root, path), "utf8")),
      );
      const { log } = await state.controller.evidence() as { log: string };
      return [log, ...logs].join("\n").split("\n").find((line) =>
        pattern.test(line)
      );
    }).toContain(reason);
  } finally {
    capture.release();
  }
});

test("composer.subagents-clear-settles-when-helpers-leave-the-view", {
  tag: ["@composer", "@sessions", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const transport = await wire(page);
  const main = "tstv1-otk";
  await state.product("prefs.set", { key: "notify.toast", value: false });
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Review finished helpers",
    sessions: [main],
  });
  await openSession(state, page, main, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "helper-review",
  });
  const opened = "tstv1-disp-5";
  await state.product("sessions.opened", { sessionID: opened, opened: true });
  const pill = page.getByRole("button", { name: /^Subagents:/ });
  await expect(pill).toHaveAccessibleName(/4 finished.*1 opened/);
  await pill.click();
  const menu = page.getByRole("menu", { name: "Subagents", exact: true });
  const clear = page.getByRole("button", {
    name: "Clear finished",
    exact: true,
  });
  const diagnostics: string[] = [];
  page.on("console", (message) => {
    if (message.text().startsWith("Action diagnostic")) {
      diagnostics.push(message.text());
    }
  });
  // Run the real post-commit deadline without spending 75 seconds on a red.
  await page.evaluate(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => timeout(ms === 75_000 ? 2_000 : ms);
  });
  await clear.click();
  await expect.poll(() =>
    transport.received.find((frame) =>
      frame.t === "request.result" &&
      transport.sent.some(({ frame: request }) =>
        request.method === "sessions.acknowledge" &&
        request.ref?.key === frame.ref?.key
      )
    )?.outcome
  ).toMatchObject({ ok: true, result: { sessions: expect.any(Array) } });
  await expect(pill).not.toHaveAccessibleName(/finished/);
  await expect(menu.locator(`[data-subagent="${opened}"]`)).toBeVisible();
  try {
    // The task roster can remove the control even while its operation is
    // stranded waiting on a stale entity. Require the replica retirement.
    await expect.poll(
      () =>
        transport.received.some((frame) =>
          frame.t === "inbox.entities" &&
          ((frame.remove ?? []) as string[]).includes("session:tstv1-disp-8")
        ),
      { timeout: 4_000 },
    ).toBe(true);
    await expect(
      page.getByText("Clear finished subagents failed", { exact: true }),
    ).toHaveCount(0);
  } finally {
    await info.attach("clear-publication", {
      body: JSON.stringify({
        diagnostics,
        frames: transport.received.filter((frame) =>
          ["inbox.patch", "index.patch", "request.result"].includes(frame.t)
        ),
      }),
      contentType: "application/json",
    });
  }
  expect(
    await state.product("sessions.acknowledge", {
      scope: "helpers",
      task: `task/${task.id}`,
    }),
  ).toEqual({ sessions: [] });
});

test("composer.subagents-clear-removes-only-finished", {
  tag: ["@composer", "@sessions", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const transport = await wire(page);
  const theme = process.env.OTK_CLEAR_THEME;
  if (theme) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await setTextSize(state, page, "125");
    await state.product("prefs.set", { key: "animationsOff", value: true });
  }
  const main = "tstv1-otk";
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Review helpers",
    sessions: [main],
  });
  for (const sessionID of [main, "tstv1-blocked"]) {
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
      sessionID,
    });
  }
  await openSession(state, page, main);
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "helper-review",
  });

  const pill = page.getByRole("button", {
    name: "Subagents: 1 needs you, 4 finished, 2 running", // D78/D81
  });
  const lamps = pill.locator(".otk-status-light:visible");
  await expect(pill).toHaveText(/^\s*1\s*4\s*2\s*$/);
  for (const [i, kind] of ["blocked", "finished", "working"].entries()) {
    await expect(lamps.nth(i)).toHaveAttribute("data-state", kind);
  }
  await pill.hover();
  if (theme) await page.screenshot({ path: info.outputPath("clear-pill.png") });
  await pill.click();
  const dropdown = page.getByRole("menu", { name: "Subagents" });
  const button = page.getByRole("button", {
    name: "Clear finished",
    includeHidden: true,
  });
  await expect(dropdown.getByRole("group", { name: "Finished 4" }))
    .toBeVisible();
  await expect(
    dropdown.getByRole("menuitem", { name: "Reported helper failure" }),
  )
    .toHaveCount(0);
  await expect(dropdown.locator('.otk-status-light[data-state="none"]'))
    .toHaveCount(0);
  await expect(button).toBeVisible();
  const geometry = () =>
    button.evaluate((node) => {
      const b = node.getBoundingClientRect();
      const i = node.querySelector("svg")!.getBoundingClientRect();
      const label = node.querySelector(".otk-control-label")!;
      const t = label.getBoundingClientRect();
      const header = node.closest(".otk-surface-title")!;
      const heading = header.querySelector("h2")!.getBoundingClientRect();
      const h = header.getBoundingClientRect();
      return {
        gaps: [
          i.left - b.left,
          i.top - b.top,
          b.bottom - i.bottom,
          b.right - t.right,
        ],
        headerInsets: [heading.left - h.left, h.right - b.right],
        oneLine: getComputedStyle(label).whiteSpace === "nowrap",
      };
    });
  for (const mode of ["hover", "focus"] as const) {
    if (mode === "hover") await button.hover();
    else {
      await page.mouse.move(0, 0);
      await page.keyboard.press("Escape");
      await expect(pill).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dropdown.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(button).toBeFocused();
      await expect(button).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Shift+Tab");
      await expect(dropdown.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(button).toBeFocused();
    }
    const { gaps, headerInsets, oneLine } = await geometry();
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(3);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
    expect(Math.abs(headerInsets[0] - headerInsets[1])).toBeLessThanOrEqual(1);
    expect(oneLine).toBe(true);
    if (theme) {
      await page.screenshot({
        path: info.outputPath(`clear-finished-${mode}.png`),
      });
    }
  }

  transport.hold((frame, request) =>
    frame.t === "inbox.patch" || frame.t === "inbox.entities" ||
    (request?.method === "sessions.acknowledge" && frame.t === "request.result")
  );
  const cell = button.locator("..").locator("..");
  const before = await cell.evaluate((node) => ({
    box: node.getBoundingClientRect().toJSON(),
    heading: node.closest(".otk-surface-title")!.querySelector("h2")!
      .getBoundingClientRect().toJSON(),
    siblings: node.parentElement!.children.length,
  }));
  await expect(cell).toHaveClass(/\botk-action-slot\b/);
  try {
    await button.click();
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(page.getByRole("status").filter({ hasText: "Clearing..." }))
      .toBeVisible();
    await expect(cell.getByRole("status")).toHaveText("Clearing...");
    await expect(cell.getByRole("status")).toBeFocused();
    const during = await cell.evaluate((node) => ({
      box: node.getBoundingClientRect().toJSON(),
      heading: node.closest(".otk-surface-title")!.querySelector("h2")!
        .getBoundingClientRect().toJSON(),
      siblings: node.parentElement!.children.length,
    }));
    expect(during).toEqual(before);
    await expect.poll(() =>
      transport.held.some(({ request }) =>
        request?.method === "sessions.acknowledge"
      )
    ).toBe(true);
  } finally {
    transport.release();
  }
  await expect(dropdown.getByRole("group", { name: /^Finished/ })).toHaveCount(
    0,
  );
  await expect(button).toHaveCount(0);
  await expect(dropdown.getByRole("group", { name: "Running 2" }))
    .toBeVisible();
  await expect(dropdown.getByRole("group", { name: "Needs you 1" }))
    .toBeVisible();
  await expect(
    page.getByRole("button", { name: "Subagents: 1 needs you, 2 running" }),
  )
    .toHaveText(/^\s*1\s*2\s*$/);
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "release",
    sessionID: "tstv1-disp-2",
  });
  const tabLamp = page.locator(`[data-tab="${task.id}"] .otk-status-light`);
  await expect(tabLamp).toHaveAttribute("data-state", "finished"); // D78
  await state.product("sessions.acknowledge", {
    scope: "subtree",
    sessionID: "tstv1-disp-2",
  });
  await expect(tabLamp).toHaveAttribute("data-state", "working");
});
