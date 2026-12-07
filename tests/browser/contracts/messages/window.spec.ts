// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { openLatestWork } from "../../pages/transcript.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import {
  copySelection,
  wheelTranscript,
  wheelViewport,
} from "../../pages/transcript.ts";
import { acquireOlderHistory } from "../../pages/history.ts";

test.describe("acquired transcript", () => {
  test.use({ profile: "contract-messages-window" });
  test("messages.earlier-page-operation-logs-the-browser-cause", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    const socket = await wire(page);
    const id = "tstv1-otk";
    const older = () =>
      socket.sent.find(({ frame }) =>
        frame.method === "session.messages" && frame.params?.sessionID === id &&
        !!frame.params.before
      )?.frame.ref?.key;
    socket.hold((frame) => {
      const key = older();
      return !!key && (frame.t === "load.chunk" &&
          (frame.request as { key: string }).key === key ||
        frame.t === "request.result" && frame.ref?.key === key);
    });
    // This read keeps the transcript busy, so do not wait for the usual
    // openSession() readiness condition before returning the held result.
    await page.goto(`${state.url}/#/local/${id}`);
    await expect(promptBox(page)).toBeAttached();
    await expect.poll(() =>
      socket.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    const result = socket.held.find(({ frame }) =>
      frame.t === "request.result"
    )!
      .frame;
    const outcome = result.outcome as {
      ok: boolean;
      result: { load: Record<string, unknown> };
    };
    expect(outcome.ok).toBe(true);
    const diagnostic = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/operation-diagnostic" &&
      response.request().headers()["x-otk-operation"] ===
        "Loading-earlier-messages"
    );
    // Exercise a real local reducer refusal after successful server resolution.
    // Do not deliver the unmodified streamed body before the refused result.
    socket.held.splice(0);
    socket.release();
    socket.fault({
      ...result,
      outcome: {
        ...outcome,
        result: {
          ...outcome.result,
          load: { ...outcome.result.load, id: "wrong-coverage-owner" },
        },
      },
    });
    const response = await diagnostic;
    expect(response.status()).toBe(204);
    const headers = response.request().headers();
    expect(decodeURIComponent(headers["x-otk-diagnostic-cause"])).toBe(
      "Invalid message coverage",
    );
    const { card } = await expectOtkNotice(page, {
      title: "Loading earlier messages failed",
      kind: "error",
      lifetime: "sticky",
      inspectDetails: async (details) => {
        await expect(details.locator("code")).toHaveText(
          headers["x-otk-diagnostic-id"],
        );
        await expect(details).not.toContainText("Invalid message coverage");
      },
    });
    await expect(card).not.toContainText("OTK has no further details");
  });

  test("messages.timeline-window-native-selection", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openSession(state, page, "tstv1-otk");
    await page.locator("[data-panel-view=timeline]").click();
    const timeline = page.locator(".otk-timeline");
    await expect.poll(() =>
      timeline.getAttribute("data-prompt-count").then(Number)
    ).toBeGreaterThanOrEqual(20);
    await acquireOlderHistory(page, 105, page.locator(".otk-timeline-older"));
    await expect(page.locator(".otk-timeline-older")).toHaveCount(0);
    expect(await page.locator("[data-role=user]").count()).toBeLessThan(20);
    await page.locator(".otk-timeline-list").hover();
    await page.mouse.wheel(0, -100000);
    await page.locator("[data-timeline-prompt=prompt-0] .otk-timeline-reveal")
      .click();
    await expect.poll(() =>
      page.evaluate(() => {
        const e = document.activeElement,
          v = document.querySelector(".otk-messages")!.getBoundingClientRect();
        if (
          e?.closest<HTMLElement>("[data-message]")?.dataset.message !==
            "prompt-0"
        ) return false;
        const r = e.getBoundingClientRect();
        return r.top >= v.top && r.bottom <= v.bottom + 1;
      })
    ).toBe(true);
    await page.context().grantPermissions([
      "clipboard-read",
      "clipboard-write",
    ]);
    await page.keyboard.press("Control+a");
    await expect(page.locator("[data-role=user]")).toHaveCount(105);
    await expect.poll(() => page.evaluate(() => getSelection()!.toString()))
      .toContain("Window prompt 104");
    await page.keyboard.press("Control+c");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    for (let i = 0; i < 105; i++) {
      expect(copied).toContain(`Window prompt ${i}`);
    }
    await page.evaluate(() => getSelection()!.removeAllRanges());
    await wheelTranscript(page, -100000);
    await expect(page.locator("[data-message=prompt-2] .otk-text p"))
      .toBeAttached();
    await page.evaluate(() => {
      const first = document.querySelector(
        "[data-message=prompt-0] .otk-text p",
      )!.firstChild!;
      const last = document.querySelector(
        "[data-message=prompt-2] .otk-text p",
      )!.firstChild!;
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(last, last.textContent!.length);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      (globalThis as typeof globalThis & { promptRange: Range }).promptRange =
        range;
    });
    await wheelTranscript(page, 100000);
    await expect.poll(() =>
      page.locator("[data-message=prompt-104]").evaluate((e) => {
        const r = e.getBoundingClientRect(),
          v = e.closest(".otk-messages")!.getBoundingClientRect();
        return r.top < v.bottom && r.bottom > v.top;
      })
    ).toBe(true);
    await page.keyboard.press("Control+c");
    const selected = await page.evaluate(() => navigator.clipboard.readText());
    for (const id of [0, 1, 2]) {
      expect(selected).toContain(`Window prompt ${id}`);
    }
    expect(
      await page.evaluate(() =>
        getSelection()!.getRangeAt(0) ===
          (globalThis as typeof globalThis & { promptRange: Range }).promptRange
      ),
    ).toBe(true);
    await wheelTranscript(page, -100000);
    await expect.poll(() => page.evaluate(() => getSelection()!.toString()))
      .toContain("Window prompt 1");
    await expect.poll(() =>
      page.locator("[data-message=prompt-0]").evaluate((e) =>
        e.getBoundingClientRect().bottom >
          e.closest(".otk-messages")!.getBoundingClientRect().top
      )
    ).toBe(true);
    await page.evaluate(() => getSelection()!.removeAllRanges());
  });
});

test.describe("prepend anchor", () => {
  test.use({ profile: "contract-messages-anchor" });
  test("messages.prepend-one-pixel-anchor", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    // Older reserve reads are intentionally held; transcript busy is expected.
    // Both views need a scrollable range before retaining a source; a short,
    // entirely visible list cannot compensate past its native boundary.
    await page.setViewportSize({ width: 1280, height: 400 });
    await state.product("layout.patch", {
      rightCollapsed: false,
      rightView: "sessions",
    });
    await page.goto(state.url + "/#/local/tstv1-otk");
    await expect(promptBox(page)).toBeAttached();
    await page.locator("[data-panel-view=timeline]").click();
    await page.locator(
      '[data-timeline-prompt="anchor-95"] .otk-timeline-reveal',
    ).click();
    await expect.poll(() =>
      page.evaluate(() =>
        document.activeElement?.closest<HTMLElement>("[data-message]")?.dataset
          .message
      )
    ).toBe("anchor-95");
    await expect.poll(() =>
      state.observe<{ pending: number }>().then((x) => x.pending)
    ).toBeGreaterThan(0);
    await page.evaluate(() =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    );
    const measure = () =>
      page.locator("[data-message=anchor-95]").evaluate((e) => ({
        top: e.getBoundingClientRect().top -
          e.closest(".otk-messages")!.getBoundingClientRect().top,
        count: Number(
          e.closest(".otk-message-flow")!.getAttribute("data-message-count"),
        ),
      }));
    const before = await measure();
    const timeline = page.locator(".otk-timeline-list");
    expect(
      await timeline.evaluate((pane) => pane.scrollHeight > pane.clientHeight),
    ).toBe(true);
    await timeline.hover();
    await page.mouse.wheel(0, -1);
    const timelineAnchor = await timeline.evaluate((pane) => {
      const bounds = pane.getBoundingClientRect();
      const row = Array.from(
        pane.querySelectorAll<HTMLElement>("[data-virtual-key]"),
      )
        .find((row) => row.getBoundingClientRect().bottom > bounds.top)!;
      return {
        key: row.dataset.virtualKey!,
        top: row.getBoundingClientRect().top - bounds.top,
      };
    });
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
    });
    await expect.poll(async () => {
      const next = await measure();
      return next.count > before.count && Math.abs(next.top - before.top) <= 1;
    }).toBe(true);
    // Timeline shares the transaction, but its acquired end never means follow.
    await expect.poll(() =>
      timeline.evaluate((pane, anchor) => {
        const row = Array.from(
          pane.querySelectorAll<HTMLElement>("[data-virtual-key]"),
        )
          .find((row) => row.dataset.virtualKey === anchor.key);
        return row
          ? Math.abs(
            row.getBoundingClientRect().top - pane.getBoundingClientRect().top -
              anchor.top,
          )
          : Infinity;
      }, timelineAnchor)
    ).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1280, height: 800 });
    for (
      const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"], [
        "otk-light-stone",
        "stone",
      ]]
    ) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await page.screenshot({
        path: info.outputPath(`sc1-source-anchor-${name}.png`),
        fullPage: true,
      });
    }
  });
  test("messages.prepend-keeps-visible-rows-mounted", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    // A prefix update moves every model offset before the owner compensates.
    // The rows in view must stay the mounted window throughout, not only the
    // focused source: a retired row remounts with unmeasured nested windows.
    await page.setViewportSize({ width: 1280, height: 900 });
    await state.product("layout.patch", {
      rightCollapsed: false,
      rightView: "sessions",
    });
    await page.goto(state.url + "/#/local/tstv1-otk");
    await expect(promptBox(page)).toBeAttached();
    await page.locator("[data-panel-view=timeline]").click();
    await page.locator(
      '[data-timeline-prompt="anchor-95"] .otk-timeline-reveal',
    ).click();
    await expect.poll(() =>
      state.observe<{ pending: number }>().then((x) => x.pending)
    ).toBeGreaterThan(0);
    await page.evaluate(() =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    );
    const visible = await page.locator(".otk-messages").evaluate((pane) => {
      const bounds = pane.getBoundingClientRect();
      const rows = Array.from(
        pane.querySelectorAll<HTMLElement>(
          '[aria-label="Transcript messages"] > .otk-virtual-item',
        ),
      ).filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      });
      const retired: string[] = [], mounted = new Set<HTMLElement>();
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of Array.from(record.addedNodes)) {
            if (
              record.target instanceof HTMLElement &&
              record.target.matches('[aria-label="Transcript messages"]') &&
              node instanceof HTMLElement &&
              node.matches(".otk-virtual-item")
            ) mounted.add(node);
          }
          for (const node of Array.from(record.removedNodes)) {
            for (const row of rows) {
              if (node.contains(row)) retired.push(row.dataset.virtualKey!);
            }
          }
        }
      }).observe(pane, { childList: true, subtree: true });
      Object.assign(globalThis, {
        prependRows: rows.map((row) => ({
          row,
          top: row.getBoundingClientRect().top - bounds.top,
        })),
        prependRetired: retired,
        prependMounted: mounted,
      });
      return rows.map((row) => row.dataset.virtualKey);
    });
    expect(visible.length).toBeGreaterThan(5);
    const count = () =>
      page.locator(".otk-message-flow").getAttribute("data-message-count")
        .then(Number);
    const before = await count();
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
    });
    await expect.poll(count).toBeGreaterThan(before);
    await page.evaluate(() =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    );
    const result = await page.locator(".otk-messages").evaluate((pane) => {
      const g = globalThis as unknown as {
        prependRows: { row: HTMLElement; top: number }[];
        prependRetired: string[];
        prependMounted: Set<HTMLElement>;
      };
      const bounds = pane.getBoundingClientRect();
      return {
        retired: g.prependRetired,
        // Rows the reader never sees must not be materialized and retired by
        // a range computed between the prefix update and its compensation.
        churned: [...g.prependMounted].filter((row) => {
          const rect = row.getBoundingClientRect();
          return !row.isConnected || rect.bottom <= bounds.top ||
            rect.top >= bounds.bottom;
        }).map((row) => row.dataset.virtualKey),
        moved: g.prependRows.filter(({ row, top }) =>
          !row.isConnected ||
          Math.abs(row.getBoundingClientRect().top - bounds.top - top) > 1
        ).map(({ row }) => row.dataset.virtualKey),
      };
    });
    expect(result).toEqual({ retired: [], churned: [], moved: [] });
  });
});

test.describe("diff window", () => {
  test.use({ profile: "contract-messages-diff" });
  test("messages.diff-native-range-measured-anchor", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await openSession(state, page, "tstv1-otk");
    const work = await openLatestWork(page);
    await page.context().grantPermissions([
      "clipboard-read",
      "clipboard-write",
    ]);
    const list = work.locator(".otk-work-list");
    await wheelViewport(list, -100);
    await page.locator(".otk-tool-toggle").click();
    await expect(page.locator(".otk-diff-text").first()).toHaveText(
      "source_line_0000 = 0;",
    );
    expect(await page.locator(".otk-diff-unified").count()).toBeLessThan(50);
    await page.evaluate(() => {
      const texts = Array.from(document.querySelectorAll(".otk-diff-text")),
        range = document.createRange();
      range.setStart(texts[0].firstChild!, 0);
      range.setEnd(texts[2].firstChild!, texts[2].textContent!.length);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      Object.assign(globalThis, {
        diffRange: range,
        diffSource: selection.toString(),
      });
    });
    await wheelViewport(list, 900);
    await expect.poll(() =>
      page.evaluate(() => {
        const g = globalThis as typeof globalThis & {
          diffRange: Range;
          diffSource: string;
        };
        return getSelection()!.getRangeAt(0) === g.diffRange &&
          g.diffRange.startContainer.isConnected &&
          getSelection()!.toString() === g.diffSource;
      })
    ).toBe(true);
    await copySelection(
      page,
      Array.from(
        { length: 3 },
        (_, i) => `source_line_${String(i).padStart(4, "0")} = ${i};`,
      ).join("\n"),
    );
    await page.evaluate(() => {
      getSelection()!.removeAllRanges();
      (document.activeElement as HTMLElement)?.blur();
    });
    await expect.poll(() =>
      page.locator(".otk-diff-unified").evaluateAll((rows) => {
        const v = document.querySelector(".otk-work-list")!
          .getBoundingClientRect();
        return rows.length > 0 && rows.every((e) => {
          const r = e.getBoundingClientRect();
          return r.bottom > v.top && r.top < v.bottom;
        });
      })
    ).toBe(true);
    const anchor = await page.locator(".otk-diff-unified").evaluateAll(
      (rows) => {
        const v = document.querySelector(".otk-work-list")!
            .getBoundingClientRect(),
          r = rows.find((e) => e.getBoundingClientRect().bottom > v.top)!;
        return {
          line: r.getAttribute("data-new-line"),
          top: r.getBoundingClientRect().top - v.top,
        };
      },
    );
    const width = (await list.boundingBox())!.width;
    await state.product("layout.patch", { rightWidth: 440 });
    await expect.poll(async () => (await list.boundingBox())?.width).not.toBe(
      width,
    );
    await expect.poll(() =>
      page.evaluate(({ line, top }) => {
        // Query and measure in one task: resize can recycle a row between a
        // locator's handle acquisition and its evaluate callback.
        const pane = document.querySelector(".otk-work-list");
        const row = pane?.querySelector(
          `.otk-diff-unified[data-new-line="${line}"]`,
        );
        if (!pane || !row) return Infinity;
        return Math.abs(
          row.getBoundingClientRect().top -
            pane.getBoundingClientRect().top - top,
        );
      }, anchor)
    ).toBeLessThanOrEqual(1);
  });
});
