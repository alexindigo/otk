// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";

test.describe("independent control", () => {
  test.use({ profile: "contract-messages-public-ui" });
  test("transport.rejected-select-control-has-no-inline-alert", {
    tag: ["@transport", "@isolated", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/?layout-tabs&reject-tab-control`);
    const strip = page.getByRole("region", { name: "Project tabs" });
    await strip.getByRole("tab", { name: /Independent task/ }).click();
    await expect.soft(strip.getByRole("alert")).toHaveCount(0);
    const cards = page.locator(".otk-toast");
    await expect(cards).toHaveCount(1);
    await cards.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(cards).toHaveCount(0);
  });
});

test.describe("real operation owner", () => {
test.use({ profile: "contract-messages-failure-ownership" });
test("transport.tab-operation-refusal-is-one-dismissible-toast", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const frames = await wire(page, (frame) => {
    // Let the actual request owner settle an invalid creation intent. This
    // exercises the strip without depending on a task-membership race.
    if (frame.method === "session.create") {
      return { ...frame, params: { directory: 1 } } as typeof frame;
    }
    return frame;
  });
  await openSession(state, page, "tstv1-core");
  await page.locator(".otk-project-tabs .otk-new-session").click();
  await expect.poll(() => {
    const request = frames.sent.find(({ frame }) =>
      frame.method === "session.create"
    )?.frame;
    return frames.received.some((frame) =>
      (frame.t === "request.result" || frame.t === "request.rejected") &&
      frame.ref?.key === request?.ref?.key
    );
  }).toBe(true);
  const cards = page.locator(".otk-toast");
  await expect(cards).toHaveCount(1);
  await expect(page.locator(".otk-project-tabs [role=alert]")).toHaveCount(0);
  const close = cards.getByRole("button", { name: "Dismiss notification" });
  await close.focus();
  await close.press("Enter");
  await expect(cards).toHaveCount(0);
});

test("transport.send-refusal-does-not-consume-draft-or-native-history", {
  tag: ["@transport", "@isolated", "@composer"],
}, async ({ isolatedState: state, page }) => {
  await openSession(state, page, "tstv1-core");
  const nativeRecord = page.locator('[data-message="assistant"]');
  await expect(nativeRecord).toContainText("Retained native failure");
  const cards = page.locator(".otk-toast");
  await expect(cards).toHaveCount(0);
  const input = page.locator("textarea[name=prompt]");
  const draft = "Keep this draft across toast dismissal";
  await input.fill(draft);
  await input.press("Enter");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("Retained native failure");
  await expect(page.locator(".otk-composer-dock")).not.toContainText(
    "Retained native failure",
  );
  await cards.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(cards).toHaveCount(0);
  await expect(input).toHaveValue(draft);
  await expect(nativeRecord).toContainText("Retained native failure");
});
});
