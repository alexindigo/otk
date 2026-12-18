// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  prompt,
  settledNativeReply,
  toolScript,
  workPanel,
} from "../../pages/transcript.ts";

const prose = "The Variant C turn path rendered cleanly.";

test("messages.turn-path-spine-geometry-and-interactions", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Variant C turn path spine",
  });
  await openSession(state, page, session.id);

  await state.controller.call("writeProjectFiles", {
    lease: state.lease.lease,
    files: { "spine-check.txt": "ok" },
  });
  await toolScript(state, "read", {
    filePath: `${state.directory}/spine-check.txt`,
  }, prose);
  await prompt(page, "Verify the Variant C turn path spine.");
  await settledNativeReply(state, session.id, prose);

  const reply = page.locator("[data-role=assistant]").last();
  await expect(reply.getByText(prose)).toBeVisible();

  const toolRow = reply.locator('[data-turn-path-kind="tool"]').first();
  const replyRow = reply.locator('[data-turn-path-kind="reply"]');
  const endRow = reply.locator('[data-turn-path-kind="end"]');
  await expect(toolRow).toBeVisible();
  await expect(replyRow).toBeVisible();
  await expect(endRow).toBeVisible();

  // Structural geometry probe: all spine beads share one vertical centerline,
  // and prose stays in one aligned right-hand column.
  const geometry = await reply.evaluate((article) => {
    const markCenterX = (kind: string) => {
      const box = article
        .querySelector(`[data-turn-path-kind="${kind}"] .otk-turn-path-mark`)!
        .getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const bodyLeft = (kind: string) =>
      article
        .querySelector(`[data-turn-path-kind="${kind}"] .otk-turn-path-body`)!
        .getBoundingClientRect().left;
    const replyMark = article
      .querySelector('[data-turn-path-kind="reply"] .otk-turn-path-mark')!
      .getBoundingClientRect();
    const firstParagraph = article
      .querySelector(".otk-message-content p")!
      .getBoundingClientRect();
    return {
      toolCenterX: markCenterX("tool"),
      replyCenterX: markCenterX("reply"),
      endCenterX: markCenterX("end"),
      toolBodyLeft: bodyLeft("tool"),
      replyBodyLeft: bodyLeft("reply"),
      endBodyLeft: bodyLeft("end"),
      replyMarkCenterY: replyMark.top + replyMark.height / 2,
      firstLineTop: firstParagraph.top,
      firstLineBottom: firstParagraph.bottom,
    };
  });
  expect(Math.abs(geometry.toolCenterX - geometry.replyCenterX))
    .toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.replyCenterX - geometry.endCenterX))
    .toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.toolBodyLeft - geometry.replyBodyLeft))
    .toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.replyBodyLeft - geometry.endBodyLeft))
    .toBeLessThanOrEqual(1);
  expect(geometry.replyMarkCenterY).toBeGreaterThanOrEqual(
    geometry.firstLineTop,
  );
  expect(geometry.replyMarkCenterY).toBeLessThanOrEqual(
    geometry.firstLineBottom,
  );

  // Hover preview via OTK's shared TooltipHost Popover.
  const toolBead = toolRow.locator(".otk-turn-path-bead");
  await expect(toolBead).toHaveAttribute("data-otk-tooltip", "action");
  await toolBead.hover();
  const tip = page.locator(".otk-popover-tooltip:popover-open");
  await expect(tip).toBeVisible();

  // Click chip to unfold inline detail line without shifting prose horizontally;
  // press Escape to fold it away cleanly.
  const chip = toolRow.locator(".otk-turn-path-chip");
  const proseBefore = (await reply.locator(".otk-message-content")
    .boundingBox())!;
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  const note = toolRow.locator(".otk-turn-path-note");
  await expect(note).toBeVisible();
  const proseExpanded = (await reply.locator(".otk-message-content")
    .boundingBox())!;
  expect(Math.abs(proseExpanded.x - proseBefore.x)).toBeLessThanOrEqual(1);

  await chip.focus();
  await page.keyboard.press("Escape");
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(note).toHaveCount(0);

  // Clicking the bead itself toggles the same inline detail line.
  await toolBead.click();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(note).toBeVisible();
  await toolBead.click();
  await expect(chip).toHaveAttribute("aria-expanded", "false");

  // Clicking the Work log end bead opens the Work panel cleanly.
  await endRow.locator(".otk-turn-path-bead").click();
  await expect(workPanel(page)).toBeVisible();
});
