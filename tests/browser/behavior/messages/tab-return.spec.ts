// SPDX-License-Identifier: LGPL-3.0-only
import { type Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { scrollTranscript, wheelTranscript } from "../../pages/transcript.ts";
import {
  expectViewportCommit,
  expectViewportEnd,
} from "../../pages/viewport-commit.ts";

test.use({ profile: "messages-tools" });

function sample(page: Page, visibility?: "hidden" | "visible") {
  return page.evaluate(async (visibility) => {
    const setVisibility = (hidden: boolean) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => hidden ? "hidden" : "visible",
      });
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    if (visibility === "visible") setVisibility(false);
    if (visibility !== "hidden") {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
    }
    const pane = document.querySelector<HTMLElement>(".otk-messages")!;
    const bounds = pane.getBoundingClientRect();
    const rows = Array.from(
      pane.querySelectorAll<HTMLElement>("[data-virtual-key]"),
    );
    const first = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    const memory = globalThis as typeof globalThis & {
      returnRows?: HTMLElement[];
    };
    if (visibility === "hidden") memory.returnRows = rows;
    const snapshot = {
      rows: rows.map((row) => row.dataset.virtualKey),
      kept: memory.returnRows!.filter((row) => rows.includes(row)).map((row) =>
        row.dataset.virtualKey
      ),
      count: Number(
        pane.querySelector(".otk-message-flow")?.getAttribute(
          "data-message-count",
        ),
      ),
      anchor: first?.dataset.virtualKey,
      offset: first ? first.getBoundingClientRect().top - bounds.top : null,
      bottom: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
      top: pane.scrollTop,
    };
    // Capture the entire row window immediately before dispatching hide.
    if (visibility === "hidden") setVisibility(true);
    return snapshot;
  }, visibility);
}

for (const minutes of [1, 5, 15]) {
  for (const reader of ["history", "tail"] as const) {
    test(`messages.tab-return-${reader}-${minutes}m`, {
      tag: ["@messages", "@isolated"],
    }, async ({ isolatedState: state, page }, info) => {
      test.setTimeout(120_000);
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Return to retained history",
        messages: Array.from({ length: 240 }, (_, i) => ({
          parts: [{ type: "text", text: `Historical prompt ${i}` }],
        })),
      });
      const socket = await wire(page);
      await page.clock.install();
      await openSession(state, page, session.id);
      const count = page.locator(".otk-message-flow");
      // D82 reserves 50 acquired messages before the observation starts;
      // its initial page fills are not a consequence of leaving the tab.
      await expect(count).toHaveAttribute("data-message-count", "50");
      await page.evaluate(() => document.fonts.ready.then(() => true));
      if (reader === "history") {
        await expect.poll(async () => {
          await wheelTranscript(page, -2000);
          return Number(await count.getAttribute("data-message-count"));
        }, { timeout: 30_000 }).toBeGreaterThanOrEqual(120);
        const { committed } = await expectViewportCommit(page);
        await wheelTranscript(page, 420);
        await expectViewportCommit(page, committed);
      } else {
        await wheelTranscript(page, -1100);
        await page.getByRole("button", { name: "Jump to latest" }).click();
        await expect.poll(() =>
          page.locator(".otk-messages").evaluate((pane) =>
            pane.scrollHeight - pane.clientHeight - pane.scrollTop
          )
        ).toBeLessThanOrEqual(1);
        await expectViewportEnd(page);
      }

      const sent = socket.sent.length;
      const received = socket.received.length;
      const initial = socket.connections();
      const before = await sample(page, "hidden");
      await page.clock.fastForward(minutes * 60_000);
      const returned = await sample(page, "visible");
      const healthy = socket.connections();
      const reads = () =>
        socket.sent.slice(sent).flatMap(({ frame }) =>
          frame.method === "session.messages" &&
            frame.params?.sessionID === session.id
            ? [{ before: frame.params.before ?? null, ref: frame.ref?.key }]
            : []
        );
      await info.attach("healthy-tab-return", {
        body: JSON.stringify({
          before,
          returned,
          initial,
          healthy,
          reads: reads(),
        }),
        contentType: "application/json",
      });

      // Independently force transport loss and let the *native* producer run
      // while the next welcome is held (no subscription/content delivered).
      let holdingWelcome = false;
      socket.hold((frame) => holdingWelcome ||= frame.t === "welcome");
      socket.close();
      await expect.poll(() => holdingWelcome).toBe(true);
      const answer = `New reply during the ${minutes}-minute return`;
      await state.queue([answer]);
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        agent: "build",
        model: { providerID: "fake", modelID: "scripted" },
        parts: [{ type: "text", text: "Catch up to this new turn" }],
      });
      await expect.poll(async () => {
        const tail = await state.native<{
          info: { role: string; time: { completed?: number } };
          parts: { text?: string }[];
        }[]>(`/session/${session.id}/message?limit=10&order=desc`);
        return tail.some(({ info, parts }) =>
          info.role === "assistant" && info.time.completed &&
          parts.some(({ text }) => text === answer)
        );
      }).toBe(true);
      socket.release();
      await expect.poll(() =>
        socket.received.slice(received).some((frame) =>
          frame.t === "transcript.resume" ||
          frame.t === "request.result" &&
            reads().some(({ ref }) => ref === frame.ref?.key)
        )
      ).toBe(true);
      if (reader === "tail") {
        const reply = page.getByText(answer, { exact: true });
        await expect(reply).toBeInViewport();
      }
      const after = await sample(page);
      const evidence = {
        minutes,
        reader,
        before,
        returned,
        after,
        initial,
        healthy,
        reads: reads(),
        transitions: socket.received.slice(received).filter((frame) =>
          frame.t === "welcome" || frame.t === "transcript.resume" ||
          frame.t === "transcript.invalidated"
        ),
      };
      await info.attach("tab-return", {
        body: JSON.stringify(evidence),
        contentType: "application/json",
      });
      console.log(
        "tab return",
        JSON.stringify({
          ...evidence,
          transitions: evidence.transitions.map(({ t, sessionID, delta }) => ({
            t,
            sessionID,
            accepted: !!delta,
          })),
        }),
      );
      expect(healthy).toEqual(initial);
      expect(returned.rows).toEqual(before.rows);
      expect(returned.kept).toEqual(before.rows);
      expect(returned.count).toBe(before.count);
      expect(before.anchor).toBeTruthy();
      expect(returned.anchor).toBe(before.anchor);
      expect(Math.abs(returned.offset! - before.offset!)).toBeLessThanOrEqual(
        1,
      );
      expect(Math.abs(returned.top - before.top)).toBeLessThanOrEqual(1);
      if (reader === "history") {
        expect(after.anchor).toBe(before.anchor);
        expect(Math.abs(after.offset! - before.offset!)).toBeLessThanOrEqual(1);
        expect(after.kept).toContain(before.anchor);
      } else {
        expect(Math.abs(after.bottom)).toBeLessThanOrEqual(1);
      }
      expect(reads()).toEqual([]);
      await scrollTranscript(page, true);
      await expect(page.getByText(answer, { exact: true })).toHaveCount(1);
    });
  }
}
