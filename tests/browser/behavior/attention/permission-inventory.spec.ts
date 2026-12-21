// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../fixtures/permission-options.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed, tool } from "../../pages/attention.ts";
import { restorePermissionDock } from "../../pages/crumbs.ts";

test.use({ profile: "isolated" });

test("attention.busy-server-keeps-selected-permission", {
  tag: ["@attention", "@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const selected = await seed(state, "Selected permission inventory");
  const unrelated = await seed(state, "Unrelated permission inventory");
  const command = "printf selected-permission-inventory";
  await tool(state, "bash", { command, description: "Selected permission" });
  await state.native(`/session/${selected.id}/prompt_async`, "POST", {
    parts: [{ type: "text", text: "Run the selected permission probe" }],
  });
  await expect.poll(
    async () =>
      (await state.native<{ sessionID: string }[]>("/permission")).some((p) =>
        p.sessionID === selected.nativeID
      ),
    { timeout: 30_000 },
  ).toBe(true);

  const frames = await wire(page);
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "permission.list" &&
    request.params?.sessionID === selected.id
  );
  await openSession(state, page, unrelated.id);
  await openSession(state, page, selected.id);
  await expect.poll(() => frames.held.length).toBeGreaterThan(0);
  const readsBeforeBurst = frames.sent.filter(({ frame }) =>
    frame.t === "request" && frame.method === "permission.list" &&
    frame.params?.sessionID === selected.id
  ).length;
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(page.getByRole("region", { name: "Permission activity" }))
    .toBeVisible();
  // Deliver more events than the shipped replay-op budget while leaving
  // the actual selected permission.list result held on the same socket.
  for (let n = 0; n < 160; n++) {
    frames.fault({
      t: "content",
      sessionID: unrelated.id,
      event: {
        op: "permission.upsert",
        request: {
          id: `unrelated-${n}`,
          sessionID: unrelated.id,
          kind: "bash",
          title: "Unrelated request",
          patterns: [],
          alwaysPatterns: [],
          options: standardPermissionOptions,
          detail: { kind: "bash", command: "printf unrelated" },
          time: 1,
        },
      },
    });
  }
  frames.release();

  await restorePermissionDock(page);
  const dock = page.locator(".otk-permission-dock");
  await expect(dock.locator(".otk-permission-command")).toHaveText(command);
  await expect(dock.getByRole("button", { name: "Allow once", exact: true }))
    .toBeVisible();
  expect(frames.sent.filter(({ frame }) =>
    frame.t === "request" && frame.method === "permission.list" &&
    frame.params?.sessionID === selected.id
  )).toHaveLength(readsBeforeBurst);
});
