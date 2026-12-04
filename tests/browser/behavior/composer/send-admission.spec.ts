// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { expect } from "../../fixtures/evidence.ts";
import { seed } from "../../pages/attention.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { pick, rightClick } from "../../pages/menus.ts";

test.use({ profile: "sessions-tasks" });

test("composer.send-admission-independent-of-phantom-promotion", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await seed(state, "Send without tab promotion");
  const wireState = await wire(page);
  wireState.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "tasks.promote" &&
    request.params?.sessionID === session.id
  );
  try {
    await openSession(state, page, session.id);
    // 2.139/D86: pinning an existing root is a separate intent from New task
    // and Send. Hold that real pending result rather than expecting Send to
    // create an empty task or move the session.
    await rightClick(page, `[data-crumb="${session.id}"]`);
    await pick(page, "Add to task...");
    await page.getByRole("button", { name: "New task...", exact: true })
      .click();
    await expect.poll(() => wireState.held.length).toBe(1);
    await state.queue(["Independent Send reached native"]);
    const input = promptBox(page);
    await input.fill("Send while the task result is held");
    await input.press("Enter");
    await expect.poll(() => wireState.held.length).toBe(1);
    await expect(
      page.getByText("Independent Send reached native", { exact: true }),
    )
      .toBeVisible();
    expect(wireState.held.map(({ frame }) => frame.outcome)).toEqual([
      expect.objectContaining({ ok: true }),
    ]);
    expect(
      wireState.sent.filter(({ frame }) => frame.method === "tasks.promote")
        .map(({ frame }) => frame.params?.sessionID),
    ).toEqual([session.id]);
    expect(
      wireState.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      )
        .map(({ frame }) => frame.params?.sessionID),
    ).toEqual([session.id]);
    expect(
      wireState.sent.filter(({ frame }) => frame.method === "tasks.create"),
    ).toHaveLength(0);
  } finally {
    wireState.release();
  }
});
