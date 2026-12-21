// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "sessions-tasks" });

test("sessions.task-images-distinguish-held-rejected-empty-and-unsupported", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await seed(state, "Image task");
  await state.product("tasks.create", {
    name: "Image task",
    directory: state.directory,
    sessions: [session.id],
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "images.list"
  );
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  const panel = page.locator(".otk-task-images");
  const empty = panel.getByText("No images in this task yet.", {
    exact: false,
  });
  await expect.poll(() => frames.held.length).toBe(1);
  await expect(panel.getByText("Finding older images...", { exact: true }))
    .toBeVisible();
  await expect(empty).toHaveCount(0);
  const { frame, request } = frames.held.shift()!;
  frames.fault({
    ...frame,
    outcome: {
      ok: false,
      error: {
        code: "native.unavailable",
        diagnosticID: "image-list-refused",
        diagnosticSource: "server",
        retry: "new-intent",
        facts: { reason: "The image list was refused" },
      },
    },
  });
  frames.release();
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(empty).toHaveCount(0);
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "images.list"
  );
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(() => frames.held[0]?.request?.params).toEqual(
    request!.params,
  );
  frames.release();
  await expect(empty).toBeVisible();

  const search = panel.getByRole("searchbox");
  await search.fill("Nothing matches");
  const noMatches = panel.getByText("No images match that file name.");
  await expect(noMatches).toBeVisible();
  const filtered = () =>
    frames.sent.filter(({ frame }) =>
      frame.method === "images.list" &&
      frame.params?.filter === "Nothing matches"
    ).length;
  const before = filtered();
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "images.list"
  );
  await search.fill("  Nothing matches  ");
  await expect(noMatches).toBeVisible();
  expect(filtered()).toBe(before);

  await panel.getByRole("button", { name: "Agent images", exact: true })
    .click();
  await expect.poll(() => frames.held.length).toBe(1);
  const agent = frames.held.shift()!;
  frames.fault({
    ...agent.frame,
    outcome: {
      ok: true,
      result: [{
        id: session.id,
        unsupported: true,
        complete: true,
        items: [],
        count: 0,
      }],
    },
  });
  frames.release();
  await expect(panel.getByText("Images aren't available for this server."))
    .toBeVisible();
  await expect(noMatches).toHaveCount(0);
});
