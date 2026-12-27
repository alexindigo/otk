// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";

test.use({ profile: "composer-pickers" });

test("composer.agent-picker-retries-a-failed-directory-watch", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Reconnect the agent catalog",
  });
  let watches = 0;
  await wire(page, (frame) => {
    const refused = { ...frame, params: { ...frame.params, directory: "" } };
    // An answered request fills the picker without a watch, so both fail.
    if (frame.method === "catalogs.demand" && watches < 2) return refused;
    if (frame.method !== "catalogs.watch" || frame.params?.files) return frame;
    watches++;
    return watches === 1 ? refused : frame;
  });
  await openSession(state, page, session.id);
  const picker = page.locator(".otk-agent-picker:not([inert] *)");
  await picker.locator(":scope > button").click();
  await expect(picker.getByText("Choices unavailable", { exact: true }))
    .toBeVisible();
  await expect(picker.getByRole("listbox")).toHaveCount(0);
  await picker.getByRole("button", { name: "Retry", exact: true }).click();
  await picker.getByRole("option", { name: "Reviewer" }).click();
  await expect(picker.locator(".otk-composer-agent")).toHaveText("Reviewer");
  expect(watches).toBe(2);
});

test("composer.agent-picker-fills-behind-a-refused-directory-watch", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Agents without a catalog watch",
  });
  let watches = 0;
  const frames = await wire(page, (frame) => {
    if (frame.method !== "catalogs.watch" || frame.params?.files) return frame;
    watches++;
    return { ...frame, params: { ...frame.params, directory: "" } };
  });
  await openSession(state, page, session.id);
  const picker = page.locator(".otk-agent-picker:not([inert] *)");
  await picker.locator(":scope > button").click();
  const reviewer = picker.getByRole("option", { name: "Reviewer" });
  await expect(reviewer).toBeVisible();
  await expect(picker.getByText("Choices unavailable", { exact: true }))
    .toHaveCount(0);
  await info.attach("agents-without-a-watch", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await reviewer.click();
  await expect(picker.locator(".otk-composer-agent")).toHaveText("Reviewer");
  expect(watches).toBe(1);
  // No stream carried them: the request itself did.
  expect(frames.received.filter((frame) => frame.t === "catalog.chunk"))
    .toEqual([]);
});

test("composer.agent-picker-choose-and-cycle", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Choose and cycle agents",
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const picker = page.locator(".otk-agent-picker:not([inert] *)");
  const trigger = picker.locator(":scope > button");
  const label = trigger.locator(".otk-composer-agent");
  await trigger.click();
  await picker.getByRole("option", { name: "Reviewer" }).click();
  await expect(label).toHaveText("Reviewer");
  const input = prompt(page);
  await expect(input).toBeFocused();
  await input.press("Tab");
  await expect(label).not.toHaveText("Reviewer");
  await expect(input).toBeFocused();
  await input.press("Shift+Tab");
  await expect(label).toHaveText("Reviewer");
  expect(
    frames.received.some((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "agents"
    ),
  ).toBe(true);
});
