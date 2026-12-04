// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  compactionBoundary,
  expectCompactionSummary,
  wheelTranscript,
} from "../../pages/transcript.ts";
import { transcriptRowViolations } from "../../pages/transcript-rows.ts";

test.use({ profile: "messages-temperature" });

for (const hidden of [false, true]) {
  test(
    hidden
      ? "sessions.hidden-compaction-tail-paints-on-reload"
      : "sessions.compaction-tail-paints-on-reload",
    {
      tag: ["@sessions", "@messages", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      test.setTimeout(120_000);
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Compaction before reload",
      });
      await page.setViewportSize({ width: 1772, height: 1244 });
      await openSession(state, page, session.id);
      const turn = "Conversation turn immediately before compaction";
      const replyEnd = "End of the newest conversation turn.";
      for (let i = 1; i <= 8; i++) {
        await state.queue([
          `Scripted reply ${i}.\n\n${"More content.\n\n".repeat(i * 4)}${
            i === 8 ? replyEnd : ""
          }`,
        ]);
        await state.native(`/session/${session.id}/message`, "POST", {
          agent: "build",
          model: { providerID: "fake", modelID: "scripted" },
          parts: [{
            type: "text",
            text: i === 8 ? turn : `Scripted prompt ${i}`,
          }],
        });
      }
      const summary = "Compaction-only tail summary.";
      await state.queue([`## Objective\n\n${summary}`]);
      await state.native(`/session/${session.id}/summarize`, "POST", {
        providerID: "fake",
        modelID: "scripted",
      });
      const v2 = session.id.startsWith("opcv2-");
      // V2 may end with an idle record, which the fixture strips after paging.
      const limit = v2 ? 2 : 1;
      await expect.poll(async () => {
        const [latest] = await state.native<{
          info: {
            type?: string;
            status?: string;
            summary?: boolean;
            time?: { completed?: number };
          };
        }[]>(`/session/${session.id}/message?limit=${limit}&order=desc`);
        return v2
          ? latest?.info.type === "compaction" &&
            latest.info.status === "completed"
          : latest?.info.summary === true && !!latest.info.time?.completed;
      }).toBe(true);

      const boundary = compactionBoundary(state).selector;
      if (hidden) {
        // Inject a mount-geometry fault. This is not a display preference:
        // the compaction marker remains part of the renderable projection.
        await page.addInitScript((boundary) => {
          document.addEventListener("DOMContentLoaded", () => {
            const style = document.createElement("style");
            style.textContent =
              `[aria-label="Transcript messages"] > [data-virtual-key]:has(${boundary}) { display: none !important; }`;
            document.head.append(style);
          });
        }, boundary);
      }
      await page.reload();
      const pane = page.getByRole("region", {
        name: "Transcript",
        exact: true,
      });
      await expect(pane).toHaveAttribute("aria-busy", "false");
      if (hidden) {
        await expect.poll(() =>
          pane.evaluate((element) => {
            const gap = element.scrollHeight - element.clientHeight -
              element.scrollTop;
            return element.scrollTop > 0 && gap <= 1;
          })
        ).toBe(true);
        await expect(pane.locator(boundary)).toBeHidden();
      } else {
        await expect(pane.locator(boundary)).toBeInViewport();
      }
      await expect(pane.getByText(replyEnd, { exact: true })).toBeInViewport();
      if (!hidden) {
        await expect.poll(() => transcriptRowViolations(pane)).toEqual([]);
        await expectCompactionSummary(state, page, summary);
      }
      await expect(
        pane.getByRole("button", { name: "Show messages", exact: true }),
      )
        .toHaveCount(0);

      const previousTurn = pane.getByText(turn, { exact: true });
      if (!await previousTurn.count()) await wheelTranscript(page, -850);
      await expect(previousTurn).toBeAttached();
      await previousTurn.scrollIntoViewIfNeeded();
      await expect(previousTurn).toBeInViewport();
    },
  );
}
