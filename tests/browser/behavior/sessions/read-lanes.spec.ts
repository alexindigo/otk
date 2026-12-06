// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";

type Session = { id: string; nativeID: string };
type Hold = { path: string; pending: boolean; lane: string } | null;

function seed(state: TestState, title: string, text: string) {
  return state.native<Session>("/session", "POST", {
    title,
    messages: [{ parts: [{ type: "text", text }] }],
  });
}

test.use({ profile: "held-native-lanes" });

for (const lane of ["native-inventory", "native-digest"] as const) {
  test(`sessions.cold-read-during-${lane}`, {
    tag: ["@sessions", "@messages", "@load"],
  }, async ({ isolatedState: state, page }, info) => {
    const body = "The cold transcript remains readable";
    const row = "Visible list peer";
    const cold = await seed(state, "Cold transcript", body);
    const background = await state.native<Session>("/session", "POST", {
      title: "Background indexing witness",
    });
    const control = (action: "hold" | "release") =>
      state.controller.call("scenario", {
        lease: state.lease.lease,
        action,
        target: lane,
        ...(lane === "native-digest" ? { sessionID: background.nativeID } : {}),
      });
    const held = async () =>
      (await state.observe<{ transport: Hold }>()).transport;
    const script = await state.queue(["Background indexing reply"], "held");
    await state.product("layout.patch", {
      leftCollapsed: false,
      rightCollapsed: false,
      rightView: "sessions",
    });
    await control("hold");
    try {
      await state.native(`/session/${background.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "Background indexing request" }],
      });
      if (lane === "native-digest") await state.release(script.gate);
      await expect.poll(held, { timeout: 30_000 }).toMatchObject({
        lane,
        pending: true,
      });
      await info.attach("native-http-held-before-open", {
        body: JSON.stringify(await held()),
        contentType: "application/json",
      });
      await seed(state, row, "Unrelated list entry");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`${state.url}/#/local/${cold.id}`);
      await Promise.all([
        expect(
          page.getByRole("region", { name: "Transcript", exact: true })
            .getByText(body, { exact: true }),
        ).toBeInViewport(),
        expect(
          page.locator(".otk-session-row").getByText(row, { exact: true }),
        ).toBeInViewport(),
      ]);
      expect(await held()).toMatchObject({ lane, pending: true });
    } finally {
      await info.attach("native-http-before-release", {
        body: JSON.stringify(await held()),
        contentType: "application/json",
      });
      await control("release");
      if (lane === "native-inventory") await state.release(script.gate);
    }
  });
}
