// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";

test.use({ profile: "contract-visual-styles" });

test("messages.fold-press-keeps-pin-on-the-rail", {
  tag: ["@messages", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.goto(`${state.url}/?scene=render-stability`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const section = page.locator('[data-stability="turn-path"]');
  const fold = section.locator(".otk-turn-path-fold-toggle");
  await fold.hover();

  function geometry() {
    return section.evaluate((element) => {
      function bounds(selector: string) {
        const { x, y, width, height } = element.querySelector(selector)!
          .getBoundingClientRect();
        return { left: x, centerX: x + width / 2, centerY: y + height / 2 };
      }
      return {
        railAbove: bounds(".otk-turn-path-row .otk-turn-path-pin"),
        railBelow: bounds(".otk-turn-path-pin.is-passthrough"),
        pin: bounds(".otk-turn-path-fold-toggle .otk-turn-path-pin"),
        sign: bounds(".otk-turn-path-fold-sign"),
      };
    });
  }

  const resting = await geometry();
  await page.mouse.down();
  try {
    await expect(section.locator(".otk-turn-path-fold-toggle:active"))
      .toHaveCount(1);
    const pressed = await geometry();
    const pinShift = {
      left: pressed.pin.left - resting.pin.left,
      centerX: pressed.pin.centerX - resting.pin.centerX,
      centerY: pressed.pin.centerY - resting.pin.centerY,
    };
    const signShift = {
      left: pressed.sign.left - resting.sign.left,
      centerX: pressed.sign.centerX - resting.sign.centerX,
      centerY: pressed.sign.centerY - resting.sign.centerY,
    };
    await info.attach("fold-press-geometry", {
      body: JSON.stringify({ resting, pressed, pinShift, signShift }, null, 2),
      contentType: "application/json",
    });

    for (
      const [part, shift] of Object.entries({ pin: pinShift, sign: signShift })
    ) {
      for (const [axis, pixels] of Object.entries(shift)) {
        expect(
          Math.abs(pixels),
          `${part} ${axis} moved ${pixels.toFixed(2)} px`,
        ).toBeLessThanOrEqual(0.1);
      }
    }
    for (const rail of [resting.railAbove, resting.railBelow]) {
      expect(Math.abs(pressed.pin.centerX - rail.centerX)).toBeLessThanOrEqual(
        0.1,
      );
    }
  } finally {
    await page.mouse.up();
  }
});

test("messages.keyed-lists-and-slots-preserve-dom-identity-across-updates", {
  tag: ["@messages", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(`${state.url}/?scene=render-stability`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  // 1. WorkStrip segments keep DOM node identity across workRuns() rebuilds.
  const workSection = page.locator('[data-stability="work-strip"]');
  const segments = workSection.locator(".otk-work-strip-segment");
  await expect(segments).toHaveCount(3);
  const segHandles = await segments.elementHandles();
  const initialLastTitle = await segments.nth(2).getAttribute("title");
  await workSection.locator('[data-trigger="work-strip"]').click();
  await expect(segments.nth(2)).not.toHaveAttribute(
    "title",
    initialLastTitle ?? "",
  );
  const segAfter = await segments.elementHandles();
  expect(segAfter.length).toBe(segHandles.length);
  for (let i = 0; i < segHandles.length; i++) {
    const same = await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [segHandles[i], segAfter[i]],
    );
    expect(same, `WorkStrip segment ${i} remounted`).toBe(true);
  }
  for (const h of [...segHandles, ...segAfter]) await h.dispose();

  // 2. Message footer facts keep DOM node identity across presentation() updates.
  const msgSection = page.locator('[data-stability="message-facts"]');
  const msgToken = msgSection.locator(".otk-message-footer .otk-token-count");
  await expect(msgToken).toContainText("1,200");
  const msgTokenBefore = await msgToken.elementHandle();
  const msgCalls = msgSection.locator(
    '.otk-message-footer span:text-is("1 calls")',
  );
  const msgCallsBefore = await msgCalls.elementHandle();
  await msgSection.locator('[data-trigger="message-facts"]').click();
  await expect(msgToken).toContainText("1,300");
  const msgTokenAfter = await msgToken.elementHandle();
  const msgCallsAfter = await msgSection.locator(
    '.otk-message-footer span:text-is("2 calls")',
  ).elementHandle();
  expect(
    await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [msgTokenBefore!, msgTokenAfter!],
    ),
    "Message footer TokenCount remounted",
  ).toBe(true);
  expect(
    await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [msgCallsBefore!, msgCallsAfter!],
    ),
    "Message footer string fact remounted",
  ).toBe(true);
  await msgTokenBefore!.dispose();
  await msgTokenAfter!.dispose();
  await msgCallsBefore!.dispose();
  await msgCallsAfter!.dispose();

  // 3. SidebarRow qualifiers keep DOM node identity across fresh inline objects.
  const rowSection = page.locator('[data-stability="sidebar-row"]');
  const qualifiers = rowSection.locator(".otk-sidebar-title-qualifier");
  await expect(qualifiers).toHaveCount(2);
  await expect(qualifiers.first()).toHaveAttribute("title", "rev-0");
  const qualBefore = await qualifiers.elementHandles();
  await rowSection.locator('[data-trigger="sidebar-row"]').click();
  await expect(qualifiers.first()).toHaveAttribute("title", "rev-1");
  const qualAfter = await qualifiers.elementHandles();
  for (let i = 0; i < qualBefore.length; i++) {
    expect(
      await page.evaluate(
        ([a, b]) => Object.is(a, b) && a.isConnected,
        [qualBefore[i], qualAfter[i]],
      ),
      `SidebarRow qualifier ${i} remounted`,
    ).toBe(true);
  }
  for (const h of [...qualBefore, ...qualAfter]) await h.dispose();

  // 4. ChromeMeta MetaText keeps DOM node identity across fresh TokenCount/TimeText items
  //    and updates string parts in place (e.g. "Digesting..." -> "1 model call").
  const metaTextSection = page.locator('[data-stability="meta-text"]');
  const metaHost = metaTextSection.locator("[data-meta-text-host]");
  const metaToken = metaTextSection.locator(".otk-token-count");
  const metaTime = metaTextSection.locator("time.otk-time");
  await expect(metaHost).toContainText("rev 0");
  await expect(metaToken).toContainText("1,200");
  const metaTokenBefore = await metaToken.elementHandle();
  const metaTimeBefore = await metaTime.elementHandle();
  await metaTextSection.locator('[data-trigger="meta-text"]').click();
  await expect(metaHost).toContainText("rev 1");
  await expect(metaToken).toContainText("1,300");
  const metaTokenAfter = await metaToken.elementHandle();
  const metaTimeAfter = await metaTime.elementHandle();
  expect(
    await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [metaTokenBefore!, metaTokenAfter!],
    ),
    "MetaText TokenCount remounted",
  ).toBe(true);
  expect(
    await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [metaTimeBefore!, metaTimeAfter!],
    ),
    "MetaText TimeText remounted",
  ).toBe(true);
  await metaTokenBefore!.dispose();
  await metaTokenAfter!.dispose();
  await metaTimeBefore!.dispose();
  await metaTimeAfter!.dispose();

  // 5. ActivityGroup status slot keeps DOM node identity across group revision updates.
  const groupSection = page.locator('[data-stability="activity-group"]');
  const groupStatus = groupSection.locator("[data-ag-status]");
  await expect(groupStatus).toHaveText("status 0");
  const groupStatusBefore = await groupStatus.elementHandle();
  await groupSection.locator('[data-trigger="activity-group"]').click();
  await expect(groupStatus).toHaveText("status 1");
  const groupStatusAfter = await groupStatus.elementHandle();
  expect(
    await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [groupStatusBefore!, groupStatusAfter!],
    ),
    "ActivityGroup status slot remounted",
  ).toBe(true);
  await groupStatusBefore!.dispose();
  await groupStatusAfter!.dispose();

  // 6. TurnPathRow keeps bead identity and action binding across stop updates.
  const turnSection = page.locator('[data-stability="turn-path"]');
  const bead = turnSection.locator(".otk-turn-path-bead");
  const beadBefore = await bead.elementHandle();
  await turnSection.locator('[data-trigger="turn-path"]').click();
  const beadAfter = await bead.elementHandle();
  expect(
    await page.evaluate(
      ([a, b]) => Object.is(a, b) && a.isConnected,
      [beadBefore!, beadAfter!],
    ),
    "TurnPathRow bead remounted",
  ).toBe(true);
  await bead.click();
  await expect(turnSection.locator("[data-turn-path-clicks]")).toHaveText("1");
  await beadBefore!.dispose();
  await beadAfter!.dispose();
});

test(
  "messages.meta-row-scroll-region-and-status-light-suppress-self-loops-and-stale-blinks",
  {
    tag: ["@messages", "@contracts", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/?scene=render-stability`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

    // 1. MetaRow (whole) does not self-loop ResizeObserver after hiding/compacting an overflowing item.
    const metaSection = page.locator('[data-stability="meta-row"]');
    const metaRow = metaSection.locator(".otk-meta-row");
    const optionalItem = metaRow.locator(".otk-meta-item").nth(2);
    await expect(optionalItem).toBeVisible();

    const metaWitness = await metaRow.evaluateHandle((row) => {
      const events: {
        rank: string | null;
        attr: string | null;
        oldValue: string | null;
      }[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if (record.target instanceof HTMLElement) {
            events.push({
              rank: record.target.dataset.metaRank ?? null,
              attr: record.attributeName,
              oldValue: record.oldValue,
            });
          }
        }
      });
      observer.observe(row, {
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["hidden", "class"],
        subtree: true,
      });
      return { events, observer };
    });

    try {
      await metaSection.locator('[data-trigger="meta-row-shrink"]').click();
      await expect(optionalItem).toBeHidden();
      // Wait several animation frames so any self-triggered ResizeObserver loop would fire.
      await page.evaluate(() =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
        )
      );
      const hiddenFlips = await metaWitness.evaluate(({ events, observer }) => {
        for (const record of observer.takeRecords()) {
          if (record.target instanceof HTMLElement) {
            events.push({
              rank: record.target.dataset.metaRank ?? null,
              attr: record.attributeName,
              oldValue: record.oldValue,
            });
          }
        }
        return events.filter((event) =>
          event.rank === "3" && event.attr === "hidden"
        );
      });
      // Hiding item 3 must happen once (oldValue=null -> hidden), never stripped back to false by a self-triggered ResizeObserver loop.
      expect(hiddenFlips).toEqual([{
        rank: "3",
        attr: "hidden",
        oldValue: null,
      }]);
    } finally {
      await metaWitness.evaluate(({ observer }) => observer.disconnect());
      await metaWitness.dispose();
    }

    // 2. ScrollRegion does not re-emit identical geometry snapshots on equal-geometry scroll events.
    const scrollSection = page.locator('[data-stability="scroll-region"]');
    const geomCount = scrollSection.locator("[data-scroll-geometry-count]");
    await expect(geomCount).not.toHaveText("0");
    const countBefore = Number(await geomCount.textContent());
    await scrollSection.locator('[data-trigger="scroll-same"]').click();
    await scrollSection.locator('[data-trigger="scroll-same"]').click();
    await page.evaluate(() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
    );
    expect(Number(await geomCount.textContent())).toBe(countBefore);

    // 3. StatusLight suppresses data-blink on "none" -> live recovery, while keeping live -> live verdict blinks.
    const lampSection = page.locator('[data-stability="status-light"]');
    const lamp = lampSection.locator(".otk-status-light");
    await expect(lamp).toHaveAttribute("data-state", "none");

    const blinkWitness = await lamp.evaluateHandle((el) => {
      const blinks: boolean[] = [];
      const observer = new MutationObserver(() => {
        if (el.hasAttribute("data-blink")) blinks.push(true);
      });
      observer.observe(el, {
        attributes: true,
        attributeFilter: ["data-blink"],
      });
      return { blinks, observer };
    });

    try {
      await lampSection.locator('[data-trigger="lamp-recover"]').click();
      await expect(lamp).toHaveAttribute("data-state", "working");
      await page.waitForTimeout(80);
      const recoveryBlinks = await blinkWitness.evaluate(({ blinks }) =>
        blinks.length
      );
      expect(
        recoveryBlinks,
        'StatusLight blinked on "none" -> "working" recovery',
      )
        .toBe(0);

      await lampSection.locator('[data-trigger="lamp-verdict"]').click();
      await expect(lamp).toHaveAttribute("data-state", "blocked");
      await expect(lamp).toHaveAttribute("data-blink", "");
    } finally {
      await blinkWitness.evaluate(({ observer }) => observer.disconnect());
      await blinkWitness.dispose();
    }
  },
);
