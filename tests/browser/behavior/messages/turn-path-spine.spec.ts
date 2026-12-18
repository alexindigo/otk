// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentClock, Message } from "@otk/protocol";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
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

test(
  "messages.turn-path-interval-spine-continuity-and-dynamic-tail-append",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Interval spine continuity",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    const firstProse = "Turn above permission shield.";
    await state.queue([firstProse]);
    await prompt(page, "Start autonomous chain.");
    await settledNativeReply(state, session.id, firstProse);

    const turn1 = page.locator("[data-role=assistant]").last();
    await expect(turn1.getByText(firstProse)).toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);
    const turn1Id = (await turn1.getAttribute("data-message"))!;

    const latestClock = (): ContentClock => {
      let clock: ContentClock | undefined;
      for (const frame of socket.received) {
        if (
          frame.t === "content" && frame.sessionID === session.id &&
          frame.clock
        ) {
          const next = frame.clock as ContentClock;
          if (!clock || clock.epoch !== next.epoch || next.seq > clock.seq) {
            clock = { ...next };
          }
        } else if (frame.t === "load.chunk") {
          const data = frame.data as {
            kind?: string;
            page?: {
              sessionID?: string;
              clock?: ContentClock;
              catchup?: { clock: ContentClock }[];
            };
          } | undefined;
          if (
            data?.kind === "message-page" &&
            data.page?.sessionID === session.id
          ) {
            const clocks = [
              ...(data.page.clock ? [data.page.clock] : []),
              ...(data.page.catchup ?? []).map((item) => item.clock),
            ];
            for (const next of clocks) {
              if (
                !clock || clock.epoch !== next.epoch || next.seq > clock.seq
              ) {
                clock = { ...next };
              }
            }
          }
        }
      }
      if (!clock) throw new Error("Missing content clock for session");
      return clock;
    };

    const clock = latestClock();
    const emitUpsert = (message: Message) => {
      clock.seq += 1;
      socket.fault({
        t: "content",
        sessionID: session.id,
        clock: { ...clock },
        event: { op: "message.upsert", message },
      });
    };

    const makePermission = (
      sessionID: string,
      id: string,
      created: number,
    ): Message => ({
      id,
      sessionID,
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:record`,
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          detail: "Write spine-proof.md",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
        },
      }],
    });

    const makeMilestone = (
      sessionID: string,
      id: string,
      created: number,
    ): Message => ({
      id,
      sessionID,
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:record`,
        name: "fixture/subagent",
        activity: {
          kindLabel: "Subagent result",
          summary: {
            kind: "subagent",
            noun: "helper finished",
            plural: "helpers finished",
          },
          entity: { label: "Junior", sessionID },
          title: "finished",
          detail: "Verify milestone rail",
          layout: "row",
          category: "delegation",
          tone: "normal",
        },
      }],
    });

    const makeAssistant = (
      sessionID: string,
      id: string,
      created: number,
      text: string,
    ): Message => ({
      id,
      sessionID,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created, completed: created + 100 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [{
        kind: "text",
        id: `${id}:text`,
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text }],
        }],
      }],
    });

    const measureChainGap = async (
      aboveSelector: string,
      middleSelector: string,
      belowSelector: string,
    ) => {
      return await page.evaluate(({ aboveSel, middleSel, belowSel }) => {
        const above = document.querySelector(aboveSel);
        const middle = document.querySelector(middleSel);
        const below = document.querySelector(belowSel);
        if (!above || !middle || !below) {
          throw new Error("Missing chain elements for geometry probe");
        }
        const abovePins = above.querySelectorAll(".otk-turn-path-pin");
        const abovePin = abovePins[abovePins.length - 1]!;
        const middlePin = middle.querySelector(".otk-turn-path-pin")!;
        const belowPin = below.querySelector(".otk-turn-path-pin")!;
        const aboveMark = above.querySelector(".otk-turn-path-mark")!
          .getBoundingClientRect();
        const middleMark = middle.querySelector(".otk-turn-path-mark")!
          .getBoundingClientRect();
        const belowMark = below.querySelector(".otk-turn-path-mark")!
          .getBoundingClientRect();
        const aboveRect = abovePin.getBoundingClientRect();
        const middleRect = middlePin.getBoundingClientRect();
        const belowRect = belowPin.getBoundingClientRect();
        const milestone = middle.closest(".otk-turn-path-milestone")!;
        const belowRow = below.querySelector(".otk-turn-path-row")!;
        return {
          middleHasFirst: middle.classList.contains("is-first"),
          middleHasLast: middle.classList.contains("is-last"),
          middleHasTailMilestone: middle.classList.contains(
            "is-tail-milestone",
          ),
          milestoneHasBelow: milestone.classList.contains(
            "has-turn-path-below",
          ),
          milestoneMarginBottom: getComputedStyle(milestone).marginBottom,
          aboveMarginBottom: getComputedStyle(above).marginBottom,
          belowFirstRowHasFirst: belowRow.classList.contains("is-first"),
          aboveAfterDisplay: getComputedStyle(abovePin, "::after").display,
          middleBeforeDisplay: getComputedStyle(middlePin, "::before").display,
          middleAfterDisplay: getComputedStyle(middlePin, "::after").display,
          belowBeforeDisplay: getComputedStyle(belowPin, "::before").display,
          gapAbove: middleRect.top - aboveRect.bottom,
          gapBelow: belowRect.top - middleRect.bottom,
          aboveCenterX: aboveMark.left + aboveMark.width / 2,
          middleCenterX: middleMark.left + middleMark.width / 2,
          belowCenterX: belowMark.left + belowMark.width / 2,
        };
      }, {
        aboveSel: aboveSelector,
        middleSel: middleSelector,
        belowSel: belowSelector,
      });
    };

    const baseTime = Date.now() + 10_000;

    // 1. Mount permission shield at the tail (no reply below yet).
    emitUpsert(makePermission(session.id, "perm-spine-1", baseTime));
    const permRow = page.locator('[data-turn-path-kind="permission-allowed"]');
    await expect(permRow).toBeVisible();
    await expect(permRow).toHaveClass(/\bis-last\b/);
    await expect(permRow).not.toHaveClass(/\bis-first\b/);

    // Open its inline disclosure before the next turn arrives to prove no remount.
    const permChip = permRow.locator(".otk-turn-path-chip");
    await permChip.click();
    await expect(permChip).toHaveAttribute("aria-expanded", "true");
    await expect(permRow.locator(".otk-turn-path-note")).toBeVisible();

    // 2. Dynamically stream Turn 2 in below the already-mounted permission shield.
    const secondProse = "Autonomous continuation below permission shield.";
    emitUpsert(
      makeAssistant(session.id, "turn-below-1", baseTime + 1000, secondProse),
    );
    const turn2 = page.locator('[data-message="turn-below-1"]');
    await expect(turn2.getByText(secondProse)).toBeVisible();

    // Permission shield must reactively connect below without dropping open disclosure.
    await expect(permRow).not.toHaveClass(/\bis-last\b/);
    await expect(permRow).not.toHaveClass(/\bis-first\b/);
    await expect(permRow).toHaveClass(/\bis-tail-milestone\b/);
    await expect(permChip).toHaveAttribute("aria-expanded", "true");
    await expect(permRow.locator(".otk-turn-path-note")).toBeVisible();

    // Close disclosure and verify 0px vertical gap above and below.
    await permChip.click();
    await expect(permChip).toHaveAttribute("aria-expanded", "false");
    const permGap = await measureChainGap(
      `[data-message="${turn1Id}"]`,
      '[data-turn-path-kind="permission-allowed"]',
      '[data-message="turn-below-1"]',
    );
    expect(permGap.middleHasFirst).toBe(false);
    expect(permGap.middleHasLast).toBe(false);
    expect(permGap.middleHasTailMilestone).toBe(true);
    expect(permGap.milestoneHasBelow).toBe(true);
    expect(permGap.milestoneMarginBottom).toBe("0px");
    expect(permGap.aboveMarginBottom).toBe("0px");
    expect(permGap.belowFirstRowHasFirst).toBe(false);
    expect(permGap.aboveAfterDisplay).not.toBe("none");
    expect(permGap.middleBeforeDisplay).not.toBe("none");
    expect(permGap.middleAfterDisplay).not.toBe("none");
    expect(permGap.belowBeforeDisplay).not.toBe("none");
    expect(Math.abs(permGap.gapAbove)).toBeLessThanOrEqual(1);
    expect(Math.abs(permGap.gapBelow)).toBeLessThanOrEqual(1);
    expect(Math.abs(permGap.aboveCenterX - permGap.middleCenterX))
      .toBeLessThanOrEqual(1);
    expect(Math.abs(permGap.middleCenterX - permGap.belowCenterX))
      .toBeLessThanOrEqual(1);

    // 3. Dynamically mount Junior finished milestone at tail, then stream Turn 3 below it.
    emitUpsert(makeMilestone(session.id, "milestone-spine-1", baseTime + 2000));
    const finishRow = page.locator('[data-turn-path-kind="finish"]');
    await expect(finishRow).toBeVisible();
    await expect(finishRow).toHaveClass(/\bis-last\b/);
    await expect(finishRow).not.toHaveClass(/\bis-first\b/);

    const thirdProse = "Turn after Junior finished.";
    emitUpsert(
      makeAssistant(session.id, "turn-below-2", baseTime + 3000, thirdProse),
    );
    await expect(
      page.locator('[data-message="turn-below-2"]').getByText(thirdProse),
    ).toBeVisible();

    const finishGap = await measureChainGap(
      '[data-message="turn-below-1"]',
      '[data-turn-path-kind="finish"]',
      '[data-message="turn-below-2"]',
    );
    expect(finishGap.middleHasFirst).toBe(false);
    expect(finishGap.middleHasLast).toBe(false);
    expect(finishGap.middleHasTailMilestone).toBe(true);
    expect(finishGap.milestoneHasBelow).toBe(true);
    expect(finishGap.milestoneMarginBottom).toBe("0px");
    expect(finishGap.aboveAfterDisplay).not.toBe("none");
    expect(finishGap.middleBeforeDisplay).not.toBe("none");
    expect(finishGap.middleAfterDisplay).not.toBe("none");
    expect(finishGap.belowBeforeDisplay).not.toBe("none");
    expect(Math.abs(finishGap.gapAbove)).toBeLessThanOrEqual(1);
    expect(Math.abs(finishGap.gapBelow)).toBeLessThanOrEqual(1);

    // 4. Initial mount proof: Turn 1 -> permission shield -> Turn 2 already present on first paint.
    const session2 = await state.native<{ id: string }>("/session", "POST", {
      title: "Initial mount interval spine",
    });
    const isSession2PageChunk = (frame: {
      t: string;
      data?: unknown;
    }): boolean => {
      if (frame.t !== "load.chunk") return false;
      const data = frame.data as {
        kind?: string;
        page?: { sessionID?: string };
      } | undefined;
      return data?.kind === "message-page" &&
        data.page?.sessionID === session2.id;
    };
    socket.hold((frame, request) =>
      isSession2PageChunk(frame) ||
      (frame.t === "request.result" &&
        request?.method === "session.messages" &&
        request.params?.sessionID === session2.id)
    );
    await page.goto(`${state.url}/#/local/${session2.id}`);
    await expect.poll(() =>
      socket.held.some(({ frame }) => isSession2PageChunk(frame))
    ).toBe(true);
    const heldIndex = socket.held.findIndex(({ frame }) =>
      isSession2PageChunk(frame)
    );
    const held = socket.held.splice(heldIndex, 1)[0]!;
    const initChunk = held.frame as {
      t: "load.chunk";
      data: {
        kind: "message-page";
        page: {
          sessionID: string;
          items: Message[];
          [key: string]: unknown;
        };
      };
      [key: string]: unknown;
    };
    const t0 = Date.now() - 5000;
    const uInit: Message = {
      id: "u-init-1",
      sessionID: session2.id,
      role: "user",
      time: { created: t0 },
      parts: [{
        kind: "text",
        id: "u-init-1:text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Initial mount prompt" }],
        }],
      }],
    };
    const initItems: Message[] = [
      uInit,
      makeAssistant(session2.id, "a-init-1", t0 + 1000, "Initial turn 1"),
      makePermission(session2.id, "perm-init-1", t0 + 2000),
      makeAssistant(session2.id, "a-init-2", t0 + 3000, "Initial turn 2"),
    ];
    socket.fault({
      ...initChunk,
      data: {
        ...initChunk.data,
        page: {
          ...initChunk.data.page,
          items: initItems,
        },
      },
    });
    // Also patch any held request.result for session2's session.messages so it
    // never overwrites the seeded initial page.
    for (const item of socket.held.splice(0)) {
      if (
        item.frame.t === "request.result" &&
        item.request?.method === "session.messages" &&
        item.request.params?.sessionID === session2.id
      ) {
        const result = item.frame.result as {
          items?: Message[];
          [key: string]: unknown;
        } | undefined;
        if (result && Array.isArray(result.items)) {
          socket.fault({
            ...item.frame,
            result: { ...result, items: initItems },
          });
          continue;
        }
      }
      item.deliver();
    }
    socket.release();

    await expect(
      page.locator('[data-message="a-init-2"]').getByText("Initial turn 2"),
    ).toBeVisible();
    const initGap = await measureChainGap(
      '[data-message="a-init-1"]',
      '[data-turn-path-kind="permission-allowed"]',
      '[data-message="a-init-2"]',
    );
    expect(initGap.middleHasFirst).toBe(false);
    expect(initGap.middleHasLast).toBe(false);
    expect(initGap.middleHasTailMilestone).toBe(true);
    expect(initGap.milestoneHasBelow).toBe(true);
    expect(initGap.milestoneMarginBottom).toBe("0px");
    expect(initGap.aboveMarginBottom).toBe("0px");
    expect(initGap.belowFirstRowHasFirst).toBe(false);
    expect(initGap.middleAfterDisplay).not.toBe("none");
    expect(Math.abs(initGap.gapAbove)).toBeLessThanOrEqual(1);
    expect(Math.abs(initGap.gapBelow)).toBeLessThanOrEqual(1);
  },
);
