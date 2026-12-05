// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { cssLength } from "../../pages/css-length.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
} from "../../pages/notice-geometry.ts";
import {
  openLatestWork,
  revealAcquired,
  scrollTranscript,
  workPanel,
} from "../../pages/transcript.ts";
test.use({ profile: "contract-messages-reading" });

test("messages.work-log-reveal-holds-through-tail-growth", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }) => {
  await page.setViewportSize({ width: 1600, height: 980 });
  await openSession(state, page, "tstv1-otk");
  const work = page.locator(".otk-work-strip");
  await expect(work).not.toHaveAttribute("aria-current", "true");
  await expect(work).toBeInViewport();
  const offset = () =>
    work.evaluate((button) => {
      const pane = button.closest(".otk-messages")!;
      return button.getBoundingClientRect().top -
        pane.getBoundingClientRect().top;
    });
  // Click the real hit point without Playwright auto-scrolling the control.
  const box = (await work.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(work).toHaveAttribute("aria-current", "true");
  await expect(page.locator("[data-tool=read] .otk-tool-toggle"))
    .toBeInViewport();
  const before = await offset();
  const pane = page.locator(".otk-messages");
  const oldHeight = await pane.evaluate((root) => {
    const height = root.scrollHeight;
    const growth = document.createElement("div");
    growth.style.height = `${root.clientHeight + 96}px`;
    growth.style.flexShrink = "0";
    root.querySelector(".otk-message-flow")!.append(growth);
    return height;
  });
  await expect.poll(() => pane.evaluate((root) => root.scrollHeight))
    .toBeGreaterThanOrEqual(oldHeight + 72);
  // Cross the flow observer's rendering boundary before inspecting the hold.
  await pane.evaluate(() =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  );
  expect(Math.abs(await offset() - before)).toBeLessThan(2);
  await expect(work).toBeInViewport();
});

test("messages.reading-column-renderers-metadata-retry-tab-title", {
  tag: ["@messages", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 2000, height: 1100 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openSession(state, page, "tstv1-otk");
  await expect(page.locator("[data-role=assistant] .otk-message-footer"))
    .toHaveCount(1);
  await expect(page).toHaveTitle("Execution — otk — OTK");
  await expect(page.locator(".otk-work-strip")).toHaveCount(1);
  await expect(page.locator(".otk-user-bubble")).toBeVisible();
  await expect(page.locator("[data-role=assistant] .otk-text").first())
    .toBeVisible();
  await openLatestWork(page);
  await expect(page.locator("[data-role=assistant] .otk-message-role"))
    .toHaveCount(0);
  const geometry = await page.evaluate(() => {
    const p = document.querySelector("[data-message=step-1] .otk-text p")!,
      // The shared CodeBlock frame owns the reading track; its renderer is inset.
      c = document.querySelector("[data-message=step-1] .otk-code-block")!,
      renderer = c.querySelector(".otk-code")!.getBoundingClientRect(),
      a = p.getBoundingClientRect(),
      z = c.getBoundingClientRect(),
      s = getComputedStyle(p);
    return {
      prose: a.width,
      code: z.width,
      left: a.left,
      codeLeft: z.left,
      containsRenderer: renderer.width > 0 && renderer.left >= z.left &&
        renderer.right <= z.right,
      font: s.fontFamily,
      size: s.fontSize,
      line: s.lineHeight,
    };
  });
  expect(geometry.prose).toBeLessThanOrEqual(736);
  expect(Math.abs(geometry.code - geometry.prose)).toBeLessThan(.5);
  expect(Math.abs(geometry.left - geometry.codeLeft)).toBeLessThan(.5);
  expect(geometry.containsRenderer).toBe(true);
  expect(geometry.font).toContain("IBM Plex Sans");
  expect([geometry.size, geometry.line]).toEqual(["14px", "24px"]);
  await expect(page.locator("[data-tool=bash] .otk-tool-toggle"))
    .toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("[data-tool=bash] .otk-tool-body")).toHaveCount(0);
  await page.locator("[data-tool=bash] .otk-tool-toggle").click();
  await expect(page.locator("[data-tool=bash] .otk-tool-output")).toHaveText(
    "reported directory",
  );
  await page.locator("[data-tool=read] .otk-tool-toggle").click();
  await expect(page.locator("[data-tool=edit] .otk-tool-body")).toHaveCount(0);
  await page.locator("[data-tool=edit] .otk-tool-toggle").click();
  // Opening Edit can window Read out of the DOM. Return to Read without
  // toggling it: the output and disclosure must survive that remount.
  const read = "[data-tool=read]";
  await revealAcquired(page, `${read} .otk-tool-toggle`);
  await expect(page.locator(`${read} .otk-tool-toggle`)).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(page.locator(`${read} .otk-tool-output`))
    .toHaveJSProperty(
      "textContent",
      "Unrecognized read result\n<literal>keep me</literal>",
    );
  await expect(page.locator(`${read} .otk-tool-output literal`))
    .toHaveCount(0);
  await page.locator(`${read} .otk-tool-toggle`).click();
  await revealAcquired(page, "[data-tool=edit] .otk-tool-toggle");
  await expect(page.locator("[data-tool=edit] .otk-tool-toggle"))
    .toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("[data-tool=edit] .otk-diff")).toContainText(
    "const after = true;",
  );
  await expect(page.locator("[data-tool=bash] .otk-tool-state")).not
    .toContainText("completed");
  await expect(page.locator(".otk-reasoning-heading")).toHaveText(
    "Thought for 4s",
  );
  await expect(
    page.locator(".otk-work-run:has([data-tool=edit]) .otk-work-run-preview"),
  ).toHaveText(
    "source.ts",
  );
  await scrollTranscript(page, true);
  await page.locator(".otk-copy-message").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("The reply is complete.");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("A readable reply");
  expect(copied).not.toContain("Reasoning remains available.");
  await page.locator(".otk-reasoning-heading").click();
  await expect(page.locator(".otk-reasoning-body")).toContainText(
    "Reasoning remains available.",
  );
  for (
    const value of [
      "test/reported-model",
      "6s",
      "interrupted",
      "76 tokens · $0.25",
    ]
  ) {
    await expect(page.locator("[data-role=assistant] .otk-message-footer"))
      .toContainText(value);
  }
  await expect(page.locator(".otk-reply-start .otk-entity-pill")).toHaveText([
    "build",
  ]);
  await page.locator(".otk-turn-usage > button").focus();
  await expect(page.locator(".otk-turn-usage :popover-open")).toBeAttached();
  await expect(page.locator(".otk-usage-breakdown tfoot tr")).toBeAttached();
  expect(
    await page.locator(".otk-usage-breakdown tfoot tr").evaluate((row) =>
      Array.from(row.children).slice(2, 7).map((c) => c.textContent)
    ),
  ).toEqual(["20", "40", "10", "4", "2"]);
  await page.keyboard.press("Escape");
  // D102: the plain ModeControl face has its own slot in settings.
  await expect(
    page.getByRole("group", { name: "Next message settings", exact: true })
      .locator(".otk-composer-mode-slot > .otk-prompt-setting"),
  ).toHaveText(
    "Build",
  );
  await expect(
    page.locator(
      ".otk-prompt-context:not([inert] *) .otk-composer-provider:not([inert] *)",
    ),
  )
    .toHaveText("test");
  await expect(
    page.locator(
      ".otk-prompt-context:not([inert] *) .otk-composer-model-name:not([inert] *)",
    ),
  )
    .toHaveText("reported-model");
  await expect(page.getByRole("button", { name: "Attach files", exact: true }))
    .toBeAttached();
  await revealAcquired(page, ".otk-user-bubble");
  const layout = await page.evaluate(() => {
    const lane = document.querySelector(".otk-message-flow")!,
      scroll = document.querySelector(".otk-messages")!,
      bubble = document.querySelector(".otk-user-bubble")!,
      composer = document.querySelector(".otk-composer")!,
      s = getComputedStyle(composer),
      v = getComputedStyle(scroll);
    return {
      lane: lane.getBoundingClientRect().toJSON(),
      scroll: scroll.getBoundingClientRect().toJSON(),
      bubble: bubble.getBoundingClientRect().toJSON(),
      composer: composer.getBoundingClientRect().toJSON(),
      expected: Math.min(
        736,
        scroll.clientWidth - parseFloat(v.paddingLeft) -
          parseFloat(v.paddingRight),
      ),
      border: s.borderTopWidth,
      radius: s.borderRadius,
      font: getComputedStyle(
        document.querySelector("[data-role=assistant] .otk-message-footer")!,
      )
        .fontFamily,
      hints: /Enter to send|Shift\+Enter for newline|1 \/ 2 \/ 3|j\/k select/
        .test(
          (document.querySelector(".otk-session-view") as HTMLElement)
            .innerText,
        ),
    };
  });
  expect(layout.lane.width).toBe(layout.expected);
  expect(
    Math.abs(
      layout.lane.left + layout.lane.right - layout.scroll.left -
        layout.scroll.right,
    ),
  ).toBeLessThan(1);
  expect(Math.abs(layout.lane.left - layout.composer.left)).toBeLessThan(.5);
  expect(Math.abs(layout.lane.right - layout.composer.right)).toBeLessThan(.5);
  expect(layout.bubble.width).toBeLessThanOrEqual(layout.lane.width * .8 + .5);
  expect(Math.abs(layout.bubble.right - layout.lane.right)).toBeLessThan(.5);
  expect([layout.border, layout.radius]).toEqual(["1px", "20px"]);
  expect(layout.font).toContain("IBM Plex Sans");
  expect(layout.hints).toBe(false);
  await expect(page.locator(".otk-role-label")).toHaveCount(0);
  // D74 / wl-5: the strip owns the hit target, type and adjacent tracks.
  await revealAcquired(page, ".otk-work-strip");
  const strip = page.locator(".otk-work-strip");
  const label = strip.locator(":scope > .otk-control-label");
  for (
    const property of ["font-size", "font-family", "font-weight", "line-height"]
  ) {
    await expect(label).toHaveCSS(
      property,
      await strip.evaluate(
        (el, property) => getComputedStyle(el).getPropertyValue(property),
        property,
      ),
    );
  }
  const stripGeometry = await strip.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const rects = Array.from(
      el.children,
      (child) => child.getBoundingClientRect(),
    );
    return {
      center: rects.map((rect) =>
        (rect.top + rect.bottom - box.top - box.bottom) / 2
      ),
      leading: rects[0].left - box.left,
      trailing: box.right - rects.at(-1)!.right,
      gaps: rects.slice(1).map((rect, index) => rect.left - rects[index].right),
      whitespace: getComputedStyle(el.children[1]).whiteSpace,
    };
  });
  for (const offset of stripGeometry.center) {
    expect(Math.abs(offset)).toBeLessThan(.5);
  }
  const spacing = await cssLength(strip, "--space-2");
  expect(stripGeometry.leading).toBe(spacing);
  expect(stripGeometry.trailing).toBe(stripGeometry.leading);
  for (const gap of stripGeometry.gaps) {
    expect(Math.abs(gap - spacing)).toBeLessThan(.5);
  }
  expect(stripGeometry.whitespace).toBe("nowrap");
  for (const width of [1280, 1600, 2000]) {
    await page.setViewportSize({ width, height: 1100 });
    await expect.poll(() =>
      page.evaluate(() => {
        const s = document.querySelector(".otk-messages")!,
          c = getComputedStyle(s),
          lane = document.querySelector(".otk-message-flow")!
            .getBoundingClientRect(),
          composer = document.querySelector(".otk-composer")!
            .getBoundingClientRect();
        return Math.abs(
              lane.width -
                Math.min(
                  736,
                  s.clientWidth - parseFloat(c.paddingLeft) -
                    parseFloat(c.paddingRight),
                ),
            ) < .5 &&
          Math.abs(lane.width - composer.width) < .5 &&
          Math.abs(lane.left - composer.left) < .5;
      })
    ).toBe(true);
  }
  await revealAcquired(page, "[data-tool=patch] .otk-tool-toggle");
  await page.locator("[data-tool=patch] .otk-tool-toggle").click();
  await expect(page.locator("[data-tool=patch] .otk-tool-body")).toBeVisible();
  await expect(
    page.locator(".otk-work-run:has([data-tool=patch]) .otk-work-run-preview"),
  ).toHaveText(
    "new-name.ts",
  );
  await expect(page.locator("[data-tool=patch] .otk-diff > header"))
    .toContainText("old-name.ts");
  await expect(page.locator("[data-tool=patch] .otk-diff > header")).not
    .toContainText("new-name.ts");
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await expect(workPanel(page)).toHaveCount(0);
  await expect(page.locator(".otk-work-strip")).not.toHaveAttribute(
    "aria-current",
    "true",
  );
  await openLatestWork(page);
  await expect(page.locator("[data-tool=edit] .otk-diff")).toBeVisible();
  await expect(page.locator("[data-tool=edit] .otk-diff > header")).toHaveCount(
    0,
  );
  const beforeRetry = await noticeGeometry(page, [
    ".otk-project-tabs",
    ".otk-messages",
    ".otk-message-flow",
    ".otk-composer",
  ]);
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "fail",
  });
  const retryLamp = page.locator(
    ".otk-session-crumb[data-crumb=tstv1-otk] .otk-status-light",
  );
  await expect(page.locator(".otk-retry-banner")).toHaveCount(0);
  await expect(retryLamp).toHaveAccessibleName(/Retrying.*attempt 2/);
  // Addendum 2 row 3: an active retry shows its cause.
  await expect(retryLamp).toHaveAccessibleName(
    /Provider is temporarily unavailable/,
  );
  const retryLabel = await retryLamp.getAttribute("aria-label");
  await expect(retryLamp).not.toHaveAttribute("aria-label", retryLabel!);
  await expectNoticeGeometry(page, beforeRetry);
  for (const theme of ["otk-dark", "otk-light"]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await retryLamp.hover();
    await expect(page.getByRole("tooltip")).toContainText("Retrying");
    await page.screenshot({
      path: info.outputPath(`notice-retry-${theme}.png`),
      animations: "disabled",
    });
  }
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "succeed",
  });
  await expect(retryLamp).not.toHaveAccessibleName(/Retrying/);
  await openSession(state, page, "tstv1-atmosphera");
  await expect(page).toHaveTitle("Approval — atmosphera — OTK");
});
