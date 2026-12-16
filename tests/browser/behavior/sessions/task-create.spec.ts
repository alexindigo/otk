// SPDX-License-Identifier: LGPL-3.0-only
import type { InboxBaseline, ServerFrame, TaskRecord } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { promptBox } from "../../support/prompt.ts";

test.use({ profile: "sessions-tasks" });
test("sessions.task-create-receipt-before-publication", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Task creation",
  });
  await state.product("prefs.set", { key: "theme", value: "otk-dark" });
  await page.setViewportSize({ width: 1280, height: 900 });
  const transport = await wire(page);
  await openSession(state, page, session.id);
  await page.locator(".otk-task-new").click();
  await page.locator("input[name=taskName]").fill("Publication-safe task");
  // Match the exact creation intent in this isolated project, even if the
  // publication arrives before its receipt supplies a task ID.
  const isCreatedTask = (task: TaskRecord) =>
    task.directory === state.directory && task.name === "Publication-safe task";
  // Recovery can deliver the same task baseline as a reply, not a push.
  transport.hold((observed, request) => {
    const frame = observed as unknown as ServerFrame;
    if (frame.t === "inbox.patch") {
      return frame.ops.some((op) =>
        op.op === "task.upsert" && isCreatedTask(op.task)
      );
    }
    if (frame.t === "inbox.snapshot") {
      return frame.inbox.tasks.some(isCreatedTask);
    }
    if (frame.t === "request.result" && request?.method === "inbox.get") {
      return frame.outcome.ok &&
        (frame.outcome.result as InboxBaseline).inbox.tasks.some(isCreatedTask);
    }
    return false;
  });
  try {
    await page.locator('dialog button[type="submit"]').click();
    // Save creates a client-side draft tab with 0 server tasks until Send.
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Publication-safe task" }))
      .toHaveAttribute("aria-selected", "true");
    expect(
      transport.sent.filter(({ frame }) =>
        frame.method === "tasks.createSession"
      ),
    ).toHaveLength(0);
    await state.queue(["ok"]);
    await promptBox(page).fill("Materialize publication-safe task");
    await promptBox(page).press("Enter");
    await expect.poll(() => {
      const key = transport.sent.find(({ frame }) =>
        frame.method === "tasks.createSession"
      )?.frame.ref?.key;
      return !!key &&
        transport.received.some((frame) =>
          frame.t === "request.result" && frame.ref?.key === key &&
          (frame.outcome as { ok: boolean }).ok
        );
    }).toBe(true);
    await expect.poll(() =>
      transport.held.some(({ frame }) =>
        JSON.stringify(frame).includes("Publication-safe task")
      )
    ).toBe(true);
    await expect(page.locator("dialog [role=alert]")).toHaveCount(0);
    // D98/D112: the receipt confirms optimistic paint. The real task must
    // be selected before held Inbox publication or a recovery read arrives.
    const task =
      (await state.product("tasks.list", { directory: state.directory })).find((
        task,
      ) => task.name === "Publication-safe task")!;
    await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
  } finally {
    transport.release();
  }
  const path = info.outputPath("task-create-after.png");
  await page.screenshot({ path, fullPage: true });
  await info.attach("task-create-after", { path, contentType: "image/png" });
});
