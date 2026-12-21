// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../support/prompt.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { expect } from "../fixtures/evidence.ts";
import { revealAcquired, scrollTranscript } from "../pages/transcript.ts";
import {
  assertViewportEnd,
  expectViewportEnd,
} from "../pages/viewport-commit.ts";
import {
  measureMessagePaint,
  type MessagePaintEvidence,
} from "../../support/message-measurements.ts";

const c7PaintCeilingMs = 500;
type NativePaintEvidence = {
  nativeTimeOrigin: number;
  catalogReads: { path: string; query: string; at: number }[];
  catalogReleasedAt: number | null;
  nativeReads: {
    path: string;
    query: string;
    at: number;
    end?: number;
  }[];
};

test.use({ profile: "contract-scale-paint" });
for (let repetition = 0; repetition < 5; repetition++) {
  test(
    `scale.newest10-cold-preloaded-paint-${repetition}`,
    { tag: ["@scale"] },
    async ({ isolatedState: state, page }, info) => {
      test.setTimeout(180_000);
      const initial = await state.observe<
        {
          counts: unknown;
          expectedCounts: { sessions: number };
          ready: string[];
          manifest: {
            sessions: { id: string; nativeID: string; directory: string }[];
          };
        }
      >();
      expect(initial.counts).toEqual(initial.expectedCounts);
      const selected = initial.manifest.sessions[0],
        landing = initial.manifest.sessions[251],
        openMain = `[data-project=${
          JSON.stringify(selected.directory)
        }] .otk-sidebar-lamp-action`,
        openLanding = `[data-project=${
          JSON.stringify(landing.directory)
        }] .otk-sidebar-lamp-action`;
      await page.setViewportSize({ width: 1280, height: 900 });
      await measureMessagePaint(
        { send: (_method, { source }) => page.addInitScript(source) },
        selected.id,
        openMain,
      );
      await page.goto(`${state.url}/#/local/${landing.id}`);
      await expect(promptBox(page)).toBeVisible();
      // This profile deliberately uses the compact rail. Its neutral lamp is
      // the visible Open project control; the expanded name button is hidden.
      await expect(page.locator(openMain)).toHaveAccessibleName(
        "Open project project",
      );
      await expect(page.locator(openMain)).toBeVisible();
      await expect.poll(() =>
        page.evaluate("messageMeasurements.snapshots.length > 0")
      ).toBe(true);
      expect(
        await page.evaluate(
          "messageMeasurements.snapshots.every(s=>s.count===0 || s.count===1)",
        ),
      ).toBe(true);
      expect(await page.evaluate("messageMeasurements.requests.length")).toBe(
        0,
      );
      const v1 = info.project.name.startsWith("scale-1.");
      const landingProviders = (read: { path: string; query: string }) =>
        read.path === "/config/providers" &&
        new URLSearchParams(read.query).get("directory") === landing.directory;
      if (v1) {
        await expect.poll(async () => {
          const { catalogReads } = await state.observe<NativePaintEvidence>({
            fields: ["catalogReads"],
          });
          return catalogReads.some(landingProviders);
        }).toBe(true);
      }
      const before = performance.now(),
        browserNow = await page.evaluate(() => performance.now()),
        sync = { before, browser: browserNow, after: performance.now() };
      await page.locator(openMain).click();
      const observations: (MessagePaintEvidence & {
        repetition: number;
        mode: "cold" | "preloaded";
      })[] = [];
      try {
        // A repeated evaluate inside Playwright records repeated DOM snapshots
        // on the renderer main thread while the paint clock is running.
        await page.waitForFunction(
          "messageMeasurements.paints.length === 1",
          undefined,
          { timeout: 10_000 },
        );
        await state.controller.call("scenario", {
          lease: state.lease.lease,
          action: "stop",
        });
        const cold = await page.evaluate<MessagePaintEvidence>(
          "messageMeasurements",
        );
        observations.push({ repetition, mode: "cold", ...cold });
        const first = cold.pages.find((p) => p.ok);
        expect(first?.ok && first.ids).toBeTruthy();
        expect(first!.ids).toEqual(
          Array.from(
            { length: 10 },
            (_, i) => `msg_scale${String(1515 + i).padStart(9, "0")}`,
          ),
        );
        expect(cold.paints).toHaveLength(1);
        // Rule 1 makes the initial scoped snapshot empty. Measure incomplete
        // population coverage at its owner instead of treating [] as all-ready.
        expect(initial.ready.length).toBeLessThan(
          initial.expectedCounts.sessions,
        );
        await expect.poll(() =>
          page.locator(".otk-message-flow").getAttribute("data-message-count")
            .then(Number)
        ).toBeGreaterThanOrEqual(20);
        // WP2 moved agent identity out of the footer. Keep the identity check
        // at its actual consumer without timing a header outside the tail view.
        await revealAcquired(page, ".otk-reply-start .otk-entity-pill");
        await expect(page.locator(".otk-reply-start .otk-entity-pill").first())
          .toHaveText("build");
        await scrollTranscript(page, true);
        await expectViewportEnd(page);
        await page.locator(openLanding).click();
        await expect(page).toHaveURL(new RegExp(`/${landing.id}$`));
        await expect(promptBox(page)).toBeVisible();
        const reads = await page.evaluate<number>(
          "messageMeasurements.requests.filter(r=>!r.before).length",
        );
        await page.locator(openMain).click();
        await page.waitForFunction(
          "messageMeasurements.paints.length === 1",
          undefined,
          { timeout: 10_000 },
        );
        const preloaded = await page.evaluate<MessagePaintEvidence>(
          "messageMeasurements",
        );
        observations.push({ repetition, mode: "preloaded", ...preloaded });
        expect(preloaded.paints).toHaveLength(1);
        expect(preloaded.requests.filter((r) => !r.before)).toHaveLength(reads);
      } finally {
        console.info(
          "Scale paint measurements",
          JSON.stringify({ repetition, observations }),
        );
        const server = await state.observe<NativePaintEvidence>();
        await info.attach("population-control-measurements", {
          body: JSON.stringify({
            initial,
            sync,
            observations,
            consumer: await page.evaluate("messageMeasurements"),
            server,
          }),
          contentType: "application/json",
        });
        for (const { mode, paints } of observations) {
          for (const { ms } of paints) {
            expect.soft(ms, `${mode} click-to-visible-source/footer (ms)`)
              .toBeLessThanOrEqual(c7PaintCeilingMs);
          }
        }
        const cold = observations.find(({ mode }) => mode === "cold");
        if (v1 && cold?.paints[0]) {
          const { at } = cold.paints[0];
          expect.soft(cold.catalogDemands.filter((demand) => demand.at <= at))
            .toContainEqual(expect.objectContaining({
              directory: landing.directory,
              kinds: ["models", "agents", "commands", "skills"],
              intent: "warm",
            }));
          // Compare the actual browser paint and native trace on the same guest.
          const paintAtProxy = at + cold.timeOrigin - server.nativeTimeOrigin;
          const companion = server.catalogReads.find(landingProviders);
          expect.soft(companion?.at ?? Infinity, "Companion read before paint")
            .toBeLessThan(paintAtProxy);
          expect.soft(
            server.catalogReleasedAt ?? -Infinity,
            "Held through paint",
          ).toBeGreaterThan(paintAtProxy);
          expect.soft(
            server.nativeReads.filter((read) =>
              read.path === "/config/providers" || read.path === "/config"
            ),
            "Model reads never use the serving process",
          ).toEqual([]);
          const newest = server.nativeReads.find((read) => {
            const query = new URLSearchParams(read.query);
            return read.path === `/session/${selected.nativeID}/message` &&
              query.get("directory") === selected.directory &&
              query.get("limit") === "10" && !query.has("before");
          });
          expect.soft(newest?.end ?? Infinity, "Native newest10 before paint")
            .toBeLessThanOrEqual(paintAtProxy);
        }
      }
    },
  );
}

test("scale.message-paint-rejects-an-uncommitted-end-fixture", {
  tag: ["@scale"],
}, () => {
  assertViewportEnd({ actual: 80, extent: 80, committed: 80, end: 80 });
  expect(() =>
    assertViewportEnd({ actual: 80, extent: 80, committed: 40, end: 80 })
  ).toThrow();
  expect(() =>
    assertViewportEnd({ actual: 80, extent: 80, committed: 80, end: 120 })
  ).toThrow();
});
