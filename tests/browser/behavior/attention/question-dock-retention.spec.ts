// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { questions, seed, tool } from "../../pages/attention.ts";
import { controlledRegion } from "../../contracts/disclosure-contract.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";

test.use({ profile: "contract-attention-native" });

test("attention.question-dock-collapse-and-input-survive-return", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const other = await seed(state, "Another session");
  const asking = await seed(state, "Question session");
  await openSession(state, page, other.id);
  await openSession(state, page, asking.id);
  const slot = page.locator(".otk-composer-slot");
  const composer = slot.locator(".otk-composer");
  const prompt = promptBox(page).and(composer.locator(".otk-prompt-input"));
  await prompt.fill("Keep my unrelated draft");
  await tool(state, "question", { questions });
  await state.native(`/session/${asking.id}/prompt_async`, "POST", {
    parts: [{ type: "text", text: "Ask about rendering" }],
  });
  const dock = page.getByRole("region", { name: "Pending question" });
  await expect(
    page.getByRole("region", { name: "Transcript", exact: true })
      .getByRole("region", { name: "Pending question" }),
  )
    .toBeVisible();
  await expect(composer).toHaveAttribute("data-takeover", "false");
  await expect(prompt).toBeEditable();
  const toggle = dock.getByRole("button", {
    name: /^(Hide|Show) the question$/,
  });
  await toggle.press("ArrowLeft");
  await expect.soft(toggle).toHaveAttribute("aria-expanded", "false", {
    timeout: 1000,
  });
  await toggle.press("ArrowRight");
  await expect(toggle).toBeFocused();
  const region = await controlledRegion(toggle);
  await expect(region).toHaveAttribute("role", "group");
  await expect(region.getByRole("button", { name: "Dismiss", exact: true }))
    .toBeVisible();
  await dock.getByRole("button", { name: /Typed/ }).click();
  await dock.getByRole("button", { name: "Hide the question" }).click();
  await expect(dock.getByRole("button", { name: "Show the question" }))
    .toBeVisible();
  await expect(region).toHaveAttribute("hidden", "");
  await openSession(state, page, other.id);
  await expect(dock).toHaveCount(0);
  await openSession(state, page, asking.id);
  await expectPrompt(prompt, "Keep my unrelated draft");
  await expect(dock.locator(".otk-question-body")).toHaveAttribute(
    "data-collapsed",
    "true",
  );
  await expect(dock.getByRole("button", { name: /Typed/ })).toHaveCount(0);
  await dock.getByRole("button", { name: "Show the question" }).click();
  await expect(dock.locator(".otk-question-answer-preview")).toHaveText(
    "Typed",
  );
  await dock.getByRole("button", { name: /^Rendering/ }).click();
  await expect(dock.getByRole("button", { name: /Typed/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});
