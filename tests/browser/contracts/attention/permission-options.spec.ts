// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";

test.use({ profile: "contract-permission-options" });
test("attention.permission-options-reply-to-the-exact-offered-choice", {
  tag: ["@attention", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const frames = await wire(page);
  await page.goto(`${state.url}/#/local/tstv1-core`);
  const dock = page.getByRole("region", { name: "Pending permission" });
  const choices = dock.locator(
    ".otk-permission-actions button:not([data-request-dismiss])",
  );
  await expect(choices).toHaveText([
    "Allow this one action",
    "Allow with narrower scope",
    "Allow for this thread",
    "Deny this action",
  ]);
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "succeed",
  });
  await dock.getByRole("button", {
    name: "Allow with narrower scope",
    exact: true,
  }).click();
  await expect(dock.getByText("Sending response...", { exact: true }))
    .toBeVisible();
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "release",
  });
  await expect(dock).toHaveCount(0);
  const sent = frames.sent.filter(({ frame }) =>
    frame.method === "permission.reply"
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]?.frame.params?.optionId).toBe("grant-scoped");
  expect((await state.observe<{ chosenOption: string }>()).chosenOption).toBe(
    "grant-scoped",
  );
});
