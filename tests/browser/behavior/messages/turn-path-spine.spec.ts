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

test(
  "messages.turn-path-polish-rail-inline-worklog-hover-timing-error-and-empty-reply",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Turn path 2.326 polish",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: { "polish-check.txt": "ok" },
    });
    await toolScript(state, "read", {
      filePath: `${state.directory}/polish-check.txt`,
    }, prose);
    await prompt(
      page,
      "Verify 1px light-grey spine, inline Work log, and left hover timing.",
    );
    await settledNativeReply(state, session.id, prose);

    const reply = page.locator("[data-role=assistant]").last();
    const toolRow = reply.locator('[data-turn-path-kind="tool"]').first();
    const endRow = reply.locator('[data-turn-path-kind="end"]');
    await expect(toolRow).toBeVisible();
    await expect(endRow).toBeVisible();

    // 1px light-grey rail + gray hollow tool bead (not orange) + inline Work log inside footer.
    const styleFacts = await reply.evaluate((article) => {
      const toolPin = article.querySelector(
        '[data-turn-path-kind="tool"] .otk-turn-path-pin',
      )!;
      const afterStyle = getComputedStyle(toolPin, "::after");
      const toolMark = article.querySelector(
        '[data-turn-path-kind="tool"] .otk-turn-path-mark',
      )!;
      const markStyle = getComputedStyle(toolMark);
      const accent = getComputedStyle(document.documentElement)
        .getPropertyValue("--otk-accent-text").trim();
      const footer = article.querySelector(".otk-message-footer")!;
      const workStrip = footer.querySelector(".otk-work-strip");
      return {
        railWidth: afterStyle.borderLeftWidth,
        markBorderColor: markStyle.borderTopColor,
        accent,
        workStripInsideFooter: !!workStrip,
        totalWorkStrips: article.querySelectorAll(".otk-work-strip").length,
      };
    });
    expect(styleFacts.railWidth).toBe("1px");
    expect(styleFacts.workStripInsideFooter).toBe(true);
    expect(styleFacts.totalWorkStrips).toBe(1);
    // Tool bead border must not use orange accent (--otk-accent-text).
    const accentRgb = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.color = "var(--otk-accent-text)";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    expect(styleFacts.markBorderColor).not.toBe(accentRgb);

    // Left-of-dot plain quiet grey hover timing readout (no pill/card box, zero layout shift).
    const toolBead = toolRow.locator(".otk-turn-path-bead");
    const hoverTime = toolRow.locator(".otk-turn-path-hover-time");
    await expect(hoverTime).toHaveCount(1);
    const proseBefore = (await reply.locator(".otk-message-content")
      .boundingBox())!;
    await toolBead.hover();
    await expect.poll(async () =>
      await hoverTime.evaluate((el) => Number(getComputedStyle(el).opacity))
    ).toBe(1);
    const hoverFacts = await toolRow.evaluate((row) => {
      const time = row.querySelector(".otk-turn-path-hover-time")!;
      const mark = row.querySelector(".otk-turn-path-mark")!;
      const timeRect = time.getBoundingClientRect();
      const markRect = mark.getBoundingClientRect();
      const style = getComputedStyle(time);
      return {
        text: time.textContent?.trim() ?? "",
        leftOfDot: timeRect.right <= markRect.left + 1,
        background: style.backgroundColor,
        borderWidth: style.borderTopWidth,
      };
    });
    expect(hoverFacts.text).toMatch(/\d:\d{2}/);
    expect(hoverFacts.leftOfDot).toBe(true);
    expect(hoverFacts.background).toBe("rgba(0, 0, 0, 0)");
    expect(hoverFacts.borderWidth).toBe("0px");
    const proseAfter = (await reply.locator(".otk-message-content")
      .boundingBox())!;
    expect(Math.abs(proseAfter.x - proseBefore.x)).toBeLessThanOrEqual(1);

    // Failed tool renders red error bead on the spine with Show in Work log and no competing red left bar.
    await state.product("permission.auto", {
      sessionID: session.id,
      enabled: true,
    });
    const failAnswer = "The failing command finished.";
    await toolScript(state, "bash", {
      command: "exit 7",
      description: "Run failing check",
    }, failAnswer);
    await prompt(page, "Run a failing tool on the spine.");
    await settledNativeReply(state, session.id, failAnswer);

    const failedReply = page.locator("[data-role=assistant]").filter({
      has: page.locator('[data-turn-path-kind="error"]'),
    }).last();
    const errorRow = failedReply.locator('[data-turn-path-kind="error"]');
    await expect(errorRow).toHaveCount(1);
    await expect(errorRow.getByRole("button", { name: "Show in Work log" }))
      .toBeVisible();
    await expect(errorRow.locator(".otk-failure-signal")).toHaveCount(0);

    // Tool-only turn (empty prose) keeps white reply bead + quiet muted italic placeholder.
    await toolScript(state, "read", {
      filePath: `${state.directory}/polish-check.txt`,
    }, "");
    const beforeEmptyCount = await page.locator("[data-role=assistant]")
      .count();
    await prompt(page, "Run a tool with empty prose reply.");
    await expect.poll(async () =>
      await page.locator("[data-role=assistant]").count()
    ).toBeGreaterThan(beforeEmptyCount);
    const emptyReply = page.locator("[data-role=assistant]").last();
    await expect(emptyReply.locator('[data-turn-path-kind="reply"]'))
      .toBeVisible();
    await expect(emptyReply.locator(".otk-turn-path-empty")).toHaveText(
      "No text beyond tool calls.",
    );
    const emptyFontStyle = await emptyReply.locator(".otk-turn-path-empty")
      .evaluate((el) => getComputedStyle(el).fontStyle);
    expect(emptyFontStyle).toBe("italic");
  },
);
