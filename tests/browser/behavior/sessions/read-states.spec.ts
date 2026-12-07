// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import { taskTab } from "../../pages/task-strip.ts";

test.use({ profile: "sessions-tasks" });

for (const surface of ["Project sessions", "Discovered sessions"] as const) {
  test(`sessions.search-read-state-${surface.split(" ")[0].toLowerCase()}`, {
    tag: ["@sessions", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const resident = await seed(state, "Assigned root");
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Assigned task",
      sessions: [resident.id],
    });
    const match = await seed(state, "Recovery witness");
    const frames = await wire(page);
    await openSession(state, page, resident.id, {
      leftCollapsed: true,
      rightCollapsed: surface === "Discovered sessions",
    });
    if (surface === "Discovered sessions") {
      await taskTab(page, "discovered").click();
    }
    const list = page.getByRole("navigation", { name: surface, exact: true });
    const search = list.getByRole("searchbox");
    await expect(list).toHaveAttribute("aria-busy", "false");
    const lookup = "Recovery witness";
    frames.hold((frame, request) =>
      request?.method === "sessions.list" && request.params?.query === lookup &&
      (frame.t === "request.result" || frame.t === "load.chunk")
    );
    await search.fill(lookup);
    await expect.poll(() =>
      frames.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    await expect(list).toHaveAttribute("aria-busy", "true");
    await expect(list.getByText("No matching sessions")).toHaveCount(0);
    const { frame, request } = frames.held.find(({ frame }) =>
      frame.t === "request.result"
    )!;
    frames.fault({
      ...frame,
      outcome: {
        ok: false,
        error: {
          code: "native.unavailable",
          diagnosticID: "session-search-refused",
          diagnosticSource: "server",
          retry: "new-intent",
          facts: { reason: "Session search was refused" },
        },
      },
    });
    frames.held.splice(0);
    frames.release();
    await expect(list.getByRole("alert")).toBeVisible();
    await expect(list).toHaveAttribute("aria-busy", "false");
    await expect(list.getByText("No matching sessions")).toHaveCount(0);
    await list.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() =>
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === "sessions.list" &&
        frame.params?.query === lookup
      ).map(({ frame }) => frame.params)
    ).toEqual([request!.params, request!.params]);
    await expect(list).toHaveAttribute("aria-busy", "false");
    await expect(list.getByRole("alert")).toHaveCount(0);
    if (surface === "Discovered sessions") {
      await expect(list.locator(`[data-session="${match.id}"]`)).toBeVisible();
    }
    await search.fill("No session has this title");
    await expect(list.getByText("No matching sessions", { exact: true }))
      .toBeVisible();
  });
}
