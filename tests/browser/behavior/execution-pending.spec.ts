// SPDX-License-Identifier: LGPL-3.0-only
import type { ProgramsFrame } from "@otk/protocol";
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession, wire } from "../fixtures/wire.ts";
import { newSessionInTask } from "../pages/crumbs.ts";

test.use({ profile: "messages-private-home" });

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
  const pane = page.getByRole("region", { name: "New session", exact: true });
  const crumb = page.locator('[data-task-member][aria-current="true"]');
  await expect(pane.getByText(/^Starting the .* container/)).toBeVisible();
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
  await expect.poll(() =>
    stream.held.filter(({ request }) => createReply(request)).length
  ).toBeGreaterThan(0);
  for (
    const reply of stream.held.filter(({ request }) => createReply(request))
  ) reply.deliver();
  const failure = pane.getByText(/^Couldn't start the .* container/);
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
    { taskID: task.id, waitFor },
    { taskID: task.id, waitFor },
  ]);
  await expect(failure).toBeVisible();
  await expect(crumb).toHaveAttribute("data-task-member", pendingID!);
  await assertNoHost();
  await pane.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await expect(toast).toHaveCount(0);
});
