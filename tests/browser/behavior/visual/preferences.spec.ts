// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { isolatedTest } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { openLatestWork, prompt } from "../../pages/transcript.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { independentPage } from "../../pages/visual.ts";

isolatedTest("visual.appearance-applies-before-the-preference-publication", {
  tag: ["@visual"],
}, async ({ isolatedState: state, page }) => {
  const traffic = await wire(page);
  await page.goto(state.url);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const reduce = page.getByRole("checkbox", { name: "Reduced colours" });
  await expect(reduce).toBeEnabled();
  await expect(reduce).not.toBeChecked();
  traffic.hold((frame, request) =>
    frame.t === "prefs" ||
    frame.t === "request.result" && request?.method === "prefs.set"
  );
  try {
    await reduce.click();
    await expect.poll(() =>
      traffic.held.some(({ frame }) =>
        (frame.prefs as { reducedColors?: boolean } | undefined)
          ?.reducedColors === true
      )
    ).toBe(true);
    await expect(reduce).toBeChecked();
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-reduced-colors",
      "",
    );
  } finally {
    traffic.release();
  }
});
test("visual.reasoning-display-persists-broadcasts-and-retains-exact-writes", {
  tag: ["@visual", "@smoke", "@smoke.preferences"],
}, async ({ state, page, browser }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Preferences",
  });
  const traffic = await wire(page);
  await openSession(state, page, session.id);
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    reasoning: [
      "**Checking preferences**\n\n",
      "Reasoning body visible only when expanded.",
    ],
    chunks: ["Preference proof."],
    delay: 150,
  });
  await prompt(page, "Reason about the display");
  await expect.poll(async () =>
    receivedPrompt(
      (await state.observe<{ requests: unknown[] }>()).requests,
      "Reason about the display",
    )
  ).toBe(true);
  await expect(
    page.locator("[data-role=assistant] .otk-text").filter({
      hasText: "Preference proof.",
    }),
  ).toHaveText("Preference proof.");
  await expect(page.locator(".otk-response-progress")).toHaveCount(0);
  // The reply owns one Work log, including bookkeeping after the answer.
  const folds = page.locator(".otk-work-strip");
  await expect(folds).toHaveCount(1);
  await expect(folds).not.toHaveAttribute("aria-current", "true");
  await openLatestWork(page);
  await expect(page.locator(".otk-reasoning-heading")).toContainText(
    "Thought",
  );
  await expect(page.locator(".otk-reasoning-body")).toHaveCount(0);
  await page.locator(".otk-reasoning-heading").click();
  await expect(page.locator(".otk-reasoning-body")).toContainText(
    "Reasoning body visible",
  );
  await page.locator(".otk-display-menu > button").click();
  await expect(page.locator("input[name=thinking]")).not.toBeChecked();
  await page.locator("input[name=thinking]").click();
  await expect(page.locator("input[name=thinking]")).toBeChecked();
  await expect.poll(async () => (await state.product("prefs.get", {})).thinking)
    .toBe("show");
  await expect(page.locator("input[name=timestamps]")).toHaveCount(0);
  await expect.poll(() =>
    page.locator(".otk-user-meta time").evaluate((el) =>
      getComputedStyle(el).visibility
    )
  ).toBe("visible");
  await page.reload();
  await openLatestWork(page);
  await expect(page.locator(".otk-reasoning-body")).toBeVisible();
  await expect(page.locator("input[name=thinking]")).toBeChecked();
  const { page: other, errors } = await independentPage(state, browser);
  await other.goto(state.url + `/#/local/${session.id}`);
  await openLatestWork(other);
  await expect(other.locator(".otk-reasoning-body")).toBeVisible();
  await page.locator(".otk-display-menu > button").click();
  await page.locator("input[name=thinking]").click();
  for (const p of [page, other]) {
    await expect(p.locator(".otk-reasoning-body")).toHaveCount(0);
    await expect(p.locator("input[name=thinking]")).not.toBeChecked();
  }
  expect((await state.product("prefs.get", {})).thinking).toBe("hide");
  expect(
    traffic.sent.filter(({ frame }) => frame.method === "prefs.set").map((
      { frame },
    ) => frame.params),
  ).toEqual([
    { key: "models.recent", value: [{ provider: "fake", model: "scripted" }] },
    { key: "thinking", value: "show" },
    { key: "thinking", value: "hide" },
  ]);
  expect(errors).toEqual([]);
});
test("visual.appearance-real-working-lights-preferences-and-reload", {
  tag: ["@visual"],
}, async ({ state, page, browser }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Visual system",
  });
  await openSession(state, page, session.id);
  const light = page.locator(
    `[data-session="${session.id}"] .otk-status-light`,
  );
  await expect(light).toHaveAttribute("data-state", "none");
  expect(
    await promptBox(page).evaluate(async (el) => {
      await document.fonts.ready;
      return getComputedStyle(el).fontFamily;
    }),
  ).toBe(
    '"IBM Plex Sans", "IBM Plex Sans JP", "Noto Sans CJK JP", "Noto Sans CJK SC", "Noto Sans CJK KR", "Hiragino Sans", sans-serif',
  );
  const gate = await state.queue([
    "Working with the visual system.",
    " Finished.",
  ], "held");
  await prompt(page, "Show the working light");
  await expect(light).toHaveAttribute("data-state", "working");
  await state.release(gate.gate);
  await expect(page.locator("[data-role=assistant] .otk-text")).toHaveText(
    "Working with the visual system. Finished.",
  );
  await expect(light).toHaveAttribute("data-state", "none");
  await page.locator(".otk-settings-entry").click();
  const { page: other, errors } = await independentPage(state, browser);
  await other.goto(state.url);
  for (const key of ["reducedColors", "animationsOff"]) {
    await page.locator(`input[name=${key}]`).click();
    const attr = key === "reducedColors"
      ? "data-otk-reduced-colors"
      : "data-otk-animations-off";
    for (const p of [page, other]) {
      await expect(p.locator("html")).toHaveAttribute(attr, "");
    }
  }
  const prefs = await state.product("prefs.get", {});
  expect(prefs.reducedColors).toBe(true);
  expect(prefs.animationsOff).toBe(true);
  await page.reload();
  for (const attr of ["data-otk-reduced-colors", "data-otk-animations-off"]) {
    await expect(page.locator("html")).toHaveAttribute(attr, "");
  }
  await openSession(state, page, session.id);
  expect(
    await light.locator(".otk-lamp-shape").evaluate((el) =>
      getComputedStyle(el).display
    ),
  ).toBe("block");
  expect(
    await light.locator(".otk-lamp-body").evaluate((el) =>
      getComputedStyle(el).display
    ),
  ).toBe("none");
  expect(errors).toEqual([]);
});
