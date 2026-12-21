// SPDX-License-Identifier: LGPL-3.0-only
import type { ProgramsFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";
import { newSessionInTask } from "../pages/crumbs.ts";
import { promptBox } from "../support/prompt.ts";

test.use({ profile: "messages-private-home" });

const instance = "Other: opencode + Claude Code (Debian)";

test("sessions.execution-waits-and-retries-without-falling-back", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }, info) => {
  await state.controller.call("writeHomeFiles", {
    lease: state.lease.lease,
    files: { "Projects/.keep": "Cg==", ".config/opencode/.keep": "Cg==" },
  });
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  const { session, task } = await state.product("tasks.createSession", {
    directory: state.directory,
    name: "Container startup",
  });
  await state.product("tasks.createSession", {
    directory: state.directory,
    name: "Another task",
  });
  const scope = { kind: "other", id: "other" } as const;
  const waitFor = {
    mode: "container",
    scope,
    template: "opencode-debian",
  } as const;
  await state.product("execution.set", waitFor);
  const stream = await wire(page);
  await openSession(state, page, session.id);
  await expect.poll(() => {
    const frame = stream.received.filter(({ t }) => t === "programs").at(-1) as
      | ProgramsFrame
      | undefined;
    return frame?.execution?.find((row) => row.scope.kind === "project")
      ?.desired;
  }).toEqual(waitFor);

  // The actual server now resolves Host; the browser still has the previous
  // publication until reconnect. A fenced create must reject, not use Host.
  const createReply = (request?: { method?: string }) =>
    request?.method === "tasks.createSession";
  stream.hold((frame, request) =>
    frame.t === "programs" || createReply(request)
  );
  await state.product("execution.set", { scope, mode: "host" });
  await newSessionInTask(page).click();
  await promptBox(page).fill("Start container session");
  await promptBox(page).press("Enter");
  const pane = page.getByRole("region", { name: "New session", exact: true });
  const crumb = page.locator('[data-task-member][aria-current="true"]');
  await expect(pane.getByText(`Starting ${instance}...`, { exact: true }))
    .toBeVisible();
  await expect(crumb).toHaveAttribute("data-task-member", /.+/);
  const pendingID = await crumb.getAttribute("data-task-member");
  await expect(crumb.locator('[data-connection-state="connecting"]'))
    .toBeVisible();
  await expect(pane.locator('[data-state="running"]')).toBeVisible();
  await expect(pane.getByRole("button", { name: "Send", exact: true }))
    .toBeDisabled();
  if (process.env.OTK_CAPTURE_MH17 === "1") {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: info.outputPath("waiting-dark.png"),
      animations: "disabled",
    });
  }
  const assertNoHost = async () => {
    const tasks = await state.product("tasks.list", {
      directory: state.directory,
    });
    expect(tasks.find(({ id }) => id === task.id)?.sessions).toEqual([
      session.id,
    ]);
  };
  // Acceptance and progress are only a prefix. Wait for the server's result
  // before delivering the create replies in their original wire order.
  await expect.poll(() =>
    stream.held.filter(({ frame, request }) =>
      createReply(request) && frame.t === "request.result"
    ).length
  ).toBeGreaterThan(0);
  for (
    const reply of stream.held.filter(({ request }) => createReply(request))
  ) reply.deliver();
  const failure = pane.getByText(`Couldn't start ${instance}`, { exact: true });
  await expect(failure).toBeVisible();
  await expect(crumb.locator('[data-connection-state="error"]')).toBeVisible();
  const toast = page.locator(".otk-toast").filter({
    has: page.getByRole("alert", {
      name:
        /^Couldn't start the .* container:.*Nothing ran on the host; the new session waits for Retry\.$/,
    }),
  });
  await expect(page.locator(".otk-toast")).toHaveCount(1);
  await expect(toast).toHaveCount(1);
  await expect(toast.getByRole("button", { name: "Details", exact: true }))
    .toBeVisible();
  const openPending = toast.getByRole("button", {
    name: "New session",
    exact: true,
  });
  await expect(openPending).toBeVisible();
  await page.getByRole("tab", { name: "Another task", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await openPending.focus();
  await page.keyboard.press("Enter");
  await expect(failure).toBeVisible();
  await expect(crumb).toHaveAttribute("data-task-member", pendingID!);
  expect(stream.sent.filter(({ frame }) => createReply(frame))).toHaveLength(1);
  await assertNoHost();

  stream.hold((frame) => frame.t === "programs");
  await pane.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(() =>
    stream.sent.filter(({ frame }) => createReply(frame)).length
  ).toBe(2);
  expect(
    stream.sent.filter(({ frame }) => createReply(frame)).map(({ frame }) =>
      frame.params
    ),
  ).toEqual([
    { taskID: task.id, waitFor, correlationKey: pendingID },
    { taskID: task.id, waitFor, correlationKey: pendingID },
  ]);
  await expect(failure).toBeVisible();
  await expect(crumb).toHaveAttribute("data-task-member", pendingID!);
  await assertNoHost();
  await pane.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await expect(toast).toHaveCount(0);
});

test("sessions.execution-pending-does-not-hide-an-explicit-selection", {
  tag: ["@sessions"],
}, async ({ isolatedState: state, page }) => {
  await state.controller.call("writeHomeFiles", {
    lease: state.lease.lease,
    files: { "Projects/.keep": "Cg==", ".config/opencode/.keep": "Cg==" },
  });
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  const { session, task } = await state.product("tasks.createSession", {
    directory: state.directory,
    name: "Pending and selected sessions",
  });
  const { session: other } = await state.product("tasks.createSession", {
    taskID: task.id,
  });
  const scope = { kind: "other", id: "other" } as const;
  const waitFor = {
    mode: "container",
    scope,
    template: "opencode-debian",
  } as const;
  await state.product("execution.set", waitFor);
  const stream = await wire(page);
  await openSession(state, page, session.id);
  await expect.poll(() => {
    const frame = stream.received.filter(({ t }) => t === "programs").at(-1) as
      | ProgramsFrame
      | undefined;
    return frame?.execution?.find((row) => row.scope.kind === "project")
      ?.desired;
  }).toEqual(waitFor);
  stream.hold((frame, request) =>
    frame.t === "programs" || request?.method === "tasks.createSession"
  );
  await state.product("execution.set", { scope, mode: "host" });
  await newSessionInTask(page).click();
  await promptBox(page).fill("Start container session in background");
  await promptBox(page).press("Enter");

  const waiting = page.getByRole("region", {
    name: "New session",
    exact: true,
  });
  const pending = page.locator("[data-task-member][data-execution-waiting]");
  // D107: a session crumb navigates; only the pending creation is a button.
  const selected = page.locator(`[data-task-member="${other.id}"]`).getByRole(
    "link",
  );
  const realPane = page.getByRole("region", { name: "Session", exact: true });
  await expect(waiting.getByText(`Starting ${instance}...`, { exact: true }))
    .toBeVisible();
  await expect(pending).toHaveAttribute("aria-current", "true");
  await selected.click();
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(realPane).toBeVisible();
  await expect(waiting).toHaveCount(0);
  await expect(pending).toBeVisible();
  await expect(pending).toHaveAttribute("data-execution-waiting", "pending");

  await pending.getByRole("button", { name: "New session", exact: true })
    .click();
  await expect(waiting.getByRole("button", { name: "Cancel", exact: true }))
    .toBeVisible();
  await expect(pending).toHaveAttribute("aria-current", "true");
  await selected.click();
  await expect(selected).toHaveAttribute("aria-current", "page");
  const replies = () =>
    stream.held.filter(({ request }) =>
      request?.method === "tasks.createSession"
    );
  await expect.poll(() =>
    replies().filter(({ frame }) => frame.t === "request.result").length
  ).toBeGreaterThan(0);
  for (const reply of replies()) reply.deliver();
  await expect(pending).toHaveAttribute("data-execution-waiting", "failed");
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(realPane).toBeVisible();

  await pending.getByRole("button", { name: "New session", exact: true })
    .click();
  await expect(waiting.getByRole("button", { name: "Retry", exact: true }))
    .toBeVisible();
  await waiting.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(pending).toHaveCount(0);
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(realPane).toBeVisible();
});
