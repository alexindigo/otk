// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  compactionBoundary,
  expectCompactionSummary,
  prompt,
} from "../../pages/transcript.ts";

test("sessions.compaction-keeps-transcript-visible", {
  tag: ["@sessions", "@load"],
}, async ({ state, page }, info) => {
  const s = await state.native<{ id: string }>("/session", "POST", {
    title: "Compaction with a visible transcript",
  });
  // All three seeded turns and the expanded summary fit without scrolling.
  await page.setViewportSize({ width: 1600, height: 1400 });
  await openSession(state, page, s.id);
  const turns = [
    "Trace the session action owners",
    "Keep the transcript as the only content store",
    "Verify the final consumer outcome",
  ].map((text) => ({
    text,
    reply: Array(10).fill(`Response to ${text}.`).join(" "),
  }));
  const pane = page.getByRole("region", { name: "Transcript", exact: true });
  for (const { text, reply } of turns) {
    await state.queue([reply]);
    await prompt(page, text);
    await expect(pane.getByText(reply, { exact: true })).toBeInViewport();
    await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
      "data-status",
      "idle",
    );
  }
  for (const { text, reply } of turns) {
    await expect(pane.getByText(text, { exact: true })).toBeInViewport();
    await expect(pane.getByText(reply, { exact: true })).toBeInViewport();
  }

  const summary = "Compaction keeps the conversation visible.";
  const command = '[data-command="session.compact"]';
  await state.queue([`## Objective\n\n${summary}`]);
  // D110: assert what stays on screen, not how fast Chromium draws frames.
  // The 1.5 s following the displayed summary is an observation window.
  const probe = await page.evaluateHandle(observeCompactionFrames, {
    command,
    summary,
    boundary: compactionBoundary(state).selector,
    turns,
  });
  try {
    await page.keyboard.press("Control+k");
    await page.locator(command).click();
    await expectCompactionSummary(state, page, summary);
    await expect(pane.getByText(summary, { exact: true })).toBeInViewport();
    const { frames, violations } = await probe.evaluate((probe) =>
      probe.result()
    );
    expect(frames, "Observed frames after the Compact click").toBeGreaterThan(
      0,
    );
    expect(violations, "Transcript continuity on every observed frame").toEqual(
      [],
    );
  } finally {
    const gaps = await probe.evaluate((probe) => probe.finish());
    await probe.dispose();
    await info.attach("redraw-latency", {
      body: JSON.stringify(gaps),
      contentType: "application/json",
    });
  }
});

// A recovered transcript must not mask a blank frame from the probe.
test("sessions.compaction-frame-probe-detects-transient-blanking", {
  tag: ["@sessions"],
}, async ({ page }) => {
  const command = '[data-command="session.compact"]';
  const boundary = "[data-summary]";
  const summary = "A visible summary";
  await page.setContent(`
    <button data-command="session.compact" onclick="blankFrame()">Compact</button>
    <div class="otk-messages">
      <div aria-label="Transcript messages">
        <div data-virtual-key="turn" style="min-height: 40px">
          <p>Newest prompt</p><p>Newest reply</p>
        </div>
        <div data-virtual-key="summary" data-summary hidden>${summary}</div>
      </div>
    </div>
    <script>
      function blankFrame() {
        const row = document.querySelector('[data-virtual-key="turn"]');
        const children = Array.from(row.childNodes);
        row.replaceChildren();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          row.replaceChildren(...children);
          document.querySelector('[data-summary]').hidden = false;
        }));
      }
    </script>
  `);
  const probe = await page.evaluateHandle(observeCompactionFrames, {
    command,
    summary,
    boundary,
    turns: [{ text: "Newest prompt", reply: "Newest reply" }],
  });
  try {
    await page.locator(command).click();
    const { violations } = await probe.evaluate((probe) => probe.result());
    expect(violations.map(({ reason }) => reason)).toEqual([
      "Blank transcript row: turn",
      "Newest turn out of view: Newest prompt",
    ]);
  } finally {
    await probe.evaluate((probe) => probe.finish());
    await probe.dispose();
  }
});

function observeCompactionFrames({ command, summary, boundary, turns }: {
  command: string;
  summary: string;
  boundary: string;
  turns: { text: string; reply: string }[];
}) {
  const gaps = {
    before: [] as number[],
    after: [] as number[],
    settled: [] as number[],
  };
  const violations = new Map<string, number>();
  let complete!: () => void;
  const done = new Promise<void>((resolve) => complete = resolve);
  let frames = 0, clicked = false, previous = performance.now();
  let summaryAt: number | undefined, request: number;

  function click(event: MouseEvent) {
    if (event.target instanceof Element && event.target.closest(command)) {
      clicked = true;
      previous = performance.now();
    }
  }

  function frame(at: number) {
    const phase = !clicked
      ? "before"
      : summaryAt === undefined
      ? "after"
      : "settled";
    gaps[phase].push(Math.max(0, at - previous));
    previous = at;
    if (clicked) {
      frames++;
      const pane = document.querySelector(".otk-messages");
      const viewport = pane?.getBoundingClientRect();
      const inView = (box: DOMRect) =>
        !!viewport && box.width > 0 && box.height > 0 &&
        box.right > Math.max(0, viewport.left) &&
        box.left < Math.min(innerWidth, viewport.right) &&
        box.bottom > Math.max(0, viewport.top) &&
        box.top < Math.min(innerHeight, viewport.bottom);
      const visible = (node: Element) =>
        node.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          contentVisibilityAuto: true,
        });
      const record = (reason: string) => {
        if (!violations.has(reason)) violations.set(reason, frames);
      };
      const rows = pane?.querySelectorAll(
        '[aria-label="Transcript messages"] > [data-virtual-key]',
      );
      if (!rows?.length) record("Transcript has no rows");
      const shown = new Set<string>();
      const range = document.createRange();
      for (const row of Array.from(rows ?? [])) {
        if (!inView(row.getBoundingClientRect())) continue;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let hasText = false;
        for (let node; (node = walker.nextNode());) {
          const text = node.textContent?.trim();
          const parent = node.parentElement;
          if (!text || !parent || !visible(parent)) continue;
          range.selectNodeContents(node);
          if (!Array.from(range.getClientRects()).some(inView)) continue;
          hasText = true;
          shown.add(text);
          if (text === summary && parent.closest(boundary)) summaryAt ??= at;
        }
        if (!hasText) {
          record(
            `Blank transcript row: ${row.getAttribute("data-virtual-key")}`,
          );
        }
      }
      for (const [i, { text, reply }] of turns.entries()) {
        if (!shown.has(text) || !shown.has(reply)) {
          record(
            `${
              i === turns.length - 1 ? "Newest" : "Previous"
            } turn out of view: ${text}`,
          );
        }
      }
    }
    if (summaryAt !== undefined && at - summaryAt >= 1500) complete();
    else request = requestAnimationFrame(frame);
  }

  document.addEventListener("click", click, { capture: true });
  request = requestAnimationFrame(frame);
  return {
    async result() {
      await done;
      return {
        frames,
        violations: Array.from(
          violations,
          ([reason, frame]) => ({ reason, frame }),
        ),
      };
    },
    finish() {
      cancelAnimationFrame(request);
      document.removeEventListener("click", click, { capture: true });
      return gaps;
    },
  };
}
