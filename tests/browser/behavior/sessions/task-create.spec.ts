// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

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
  // Recovery can deliver the same task baseline as a reply, not a push.
  transport.hold((frame, request) =>
    frame.t === "inbox.patch" || frame.t === "inbox.snapshot" ||
    (frame.t === "request.result" && request?.method === "inbox.get")
  );
  try {
    await page.locator('dialog button[type="submit"]').click();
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
    await page.evaluate(() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
    );
    await expect(page.locator("dialog [role=alert]")).toHaveCount(0);
    await expect(page.locator("dialog")).toHaveCount(1);
  } finally {
    transport.release();
  }
  await expect(page.locator("dialog")).toHaveCount(0);
  const task =
    (await state.product("tasks.list", { directory: state.directory })).find((
      task,
    ) => task.name === "Publication-safe task")!;
  await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const path = info.outputPath("task-create-after.png");
  await page.screenshot({ path, fullPage: true });
  await info.attach("task-create-after", { path, contentType: "image/png" });
});
