// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../fixtures/evidence.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { openSession } from "../fixtures/wire.ts";
import {
  compactionBoundary,
  expectCompactionBetween,
  expectCompactionSummary,
  prompt,
  recordToggle,
  revealAcquired,
} from "../pages/transcript.ts";
import { sessionContext } from "../pages/sessions.ts";

test.use({ profile: "revert-native", deviceScaleFactor: 1.25 });
test(
  "sessions.native-compaction-lifecycle-survives-prompt-independent-context",
  {
    tag: ["@sessions", "@composer", "@messages"],
  },
  async ({ isolatedState: state, page }) => {
    test.setTimeout(120_000);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Transcript boundary review",
      messages: [{ parts: [{ type: "text", text: "Context to summarize" }] }],
    });
    await openSession(state, page, session.id);
    // Both native lifecycles drive one typed transcript boundary (2.141).
    const compaction = compactionBoundary(state);
    const divider = page.locator(compaction.title);
    const boundary = page.locator(compaction.records).and(
      page.locator(".otk-boundary"),
    );
    const capture = async (phase: string, target = boundary.last()) => {
      const directory = process.env.OTK_BOUNDARY_CAPTURE_DIR;
      if (!directory) return;
      const key = await target.getAttribute("data-boundary");
      await state.product("layout.patch", {
        leftCollapsed: true,
        rightCollapsed: true,
      });
      // The shipped shell has a 600 CSS px minimum, unlike the mock.
      for (const [width, label] of [[1056, "wide"], [600, "narrow"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await revealAcquired(
          page,
          `[data-message=${JSON.stringify(key)}] .otk-boundary`,
        );
        for (
          const [theme, name] of [
            ["otk-dark", "dark"],
            ["otk-light", "linen"],
            ["otk-light-stone", "stone"],
          ]
        ) {
          await state.product("prefs.set", { key: "theme", value: theme });
          await expect(page.locator("html")).toHaveAttribute(
            "data-otk-theme",
            theme,
          );
          await expect(target).toBeInViewport();
          await target.locator(".otk-dot-rail-light").evaluateAll((lights) => {
            for (const [index, light] of lights.entries()) {
              for (const animation of light.getAnimations()) {
                animation.pause();
                animation.currentTime = index === 0 ? 1300 : 1100;
              }
            }
          });
          await page.screenshot({
            path: `${directory}/${phase}-${label}-${name}.png`,
            fullPage: true,
          });
        }
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await state.product("layout.patch", {
        leftCollapsed: false,
        rightCollapsed: false,
        rightView: "sessions",
      });
    };
    const gate = await state.queue([
      "## Objective\n\nA native compaction summary.",
    ], "held");
    await sessionContext(
      page,
      `[data-session="${session.id}"]`,
      "session.compact",
    );
    await page.keyboard.press("Escape");
    await expect(divider).toHaveText(compaction.running);
    await expect(boundary).toHaveAttribute("data-phase", "live");
    await expect(boundary.locator('.otk-status-light[data-state="working"]'))
      .toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);
    const age = boundary.locator(".otk-boundary-meta time");
    const firstAge = await age.textContent();
    await expect(age).not.toHaveText(firstAge!);
    const lights = boundary.locator(".otk-dot-rail-light");
    const motion = () =>
      lights.evaluateAll((els) =>
        els.map((el) =>
          el.getAnimations().map((a) => ({
            state: a.playState,
            keyframes: (a.effect as KeyframeEffect).getKeyframes().map((k) =>
              k.translate
            ),
          }))
        )
      );
    await expect.poll(motion).toEqual([1, -1].map((sign) => [{
      state: "running",
      keyframes: [
        expect.stringMatching(sign === 1 ? /^-/ : /^\d/),
        expect.stringMatching(sign === 1 ? /^\d/ : /^-/),
        expect.stringMatching(sign === 1 ? /^\d/ : /^-/),
      ],
    }]));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(motion).toEqual([[], []]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await state.product("prefs.set", { key: "animationsOff", value: true });
    await expect(page.locator("html")).toHaveAttribute(
      "data-otk-animations-off",
      "",
    );
    await expect.poll(motion).toEqual([[], []]);
    await state.product("prefs.set", { key: "animationsOff", value: false });
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-otk-animations-off",
    );
    await capture("live");
    await state.release(gate.gate);
    await expect(divider).toHaveText(compaction.completed);
    await expect(boundary).toHaveAttribute("data-phase", "done");
    await expect(boundary).toHaveAttribute("data-current", "true");
    await expect(boundary.locator(".otk-status-light")).toHaveCount(0);
    const detail = boundary.locator(".otk-token-count");
    if (await detail.count()) {
      await expect(detail).toHaveAccessibleName(
        /^\d[\d.]*[KM]? to \d[\d.]*[KM]? tokens$/,
      );
    }
    await capture("done");
    await expectCompactionSummary(state, page, "A native compaction summary.");
    await expect(boundary.getByRole("button", { name: "More", exact: true }))
      .toHaveCount(0);
    await expect(boundary.locator(".otk-boundary-body")).not.toHaveClass(
      /is-clipped/,
    );
    await expect(boundary.locator("time[data-record-time]")).toBeVisible();
    await expect(boundary.getByRole("button", { name: "Source", exact: true }))
      .toBeVisible();
    await expect(boundary.locator(".otk-tree-node")).toHaveCount(0);
    if (state.controller.info!.version.startsWith("2.")) {
      await expect(
        page.locator(".otk-user-bubble").filter({
          hasText: "A native compaction summary.",
        }),
      ).toHaveCount(0);
    }
    await expect(page.locator(`[data-session="${session.id}"]`))
      .toHaveAttribute("data-status", "idle");
    await page.reload();
    await expect(divider).toHaveText(compaction.completed);
    const row = page.locator(`[data-session="${session.id}"]`);
    await expect(boundary).toHaveAttribute("data-phase", "done");
    await expect(recordToggle(boundary)).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(row.locator(".otk-sidebar-title-text")).not.toContainText(
      /compact/i,
    );
    const fresh = async () => {
      const text = `Fresh context for compaction ${await boundary.count()}.`;
      await state.queue([text]);
      await prompt(page, `Add context ${await boundary.count()}`);
      await expect(
        page.locator('[data-role="assistant"]').filter({ hasText: text }),
      ).toBeVisible();
      await expect(row).toHaveAttribute("data-status", "idle");
    };
    await fresh();
    const longSummary =
      "## Objective\n\nPreserve the ongoing work.\n\n## Discoveries\n\n" +
      Array.from(
        { length: 28 },
        (_, i) =>
          `Finding ${
            i + 1
          }: The native transcript is the authority for work and its outcome.`,
      )
        .join("\n\n");
    await state.queue([longSummary]);
    await sessionContext(
      page,
      `[data-session="${session.id}"]`,
      "session.compact",
    );
    const completed = boundary.and(
      page.locator('.otk-boundary[data-phase="done"]'),
    );
    await expect(completed).toHaveCount(2);
    await expect(completed.first()).toHaveAttribute("data-current", "false");
    await expect(completed.last()).toHaveAttribute("data-current", "true");
    await capture("multi", completed.last());
    await expectCompactionSummary(state, page, "Preserve the ongoing work.");
    const more = completed.last().getByRole("button", {
      name: "More",
      exact: true,
    });
    await expect(more).toBeVisible();
    await expect(completed.last().locator(".otk-boundary-body")).toHaveClass(
      /is-clipped/,
    );
    await capture("open", completed.last());
    await more.click();
    await expect(
      completed.last().getByRole("button", { name: "Less", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(completed.last().locator(".otk-boundary-body")).not
      .toHaveClass(/is-capped/);
    await expect(row).toHaveAttribute("data-status", "idle");
    // V2 reports a native failed compaction record; V1 accepts free-form summaries.
    if (state.controller.info!.version.startsWith("2.")) {
      await fresh();
      await state.queue(["Intentionally invalid native summary."]);
      await state.queue(["Intentionally invalid retry summary."]);
      await sessionContext(
        page,
        `[data-session="${session.id}"]`,
        "session.compact",
      );
      await expect(divider.last()).toHaveText(
        "Compaction failed",
      );
      await expect(page.locator(".otk-messages")).toContainText(
        "Compaction summary did not match the required template",
      );
      const failed = page.locator('.otk-boundary[data-phase="failed"]');
      await expect(failed.locator(".otk-failure-reason").first()).toBeVisible();
      await expect(recordToggle(failed)).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await capture("failed", failed);
      await page.reload();
      await expect(divider.last()).toHaveText(
        "Compaction failed",
      );
    }
  },
);

test("sessions.native-compaction-is-a-top-level-boundary", {
  tag: ["@sessions", "@messages"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Compaction between replies",
  });
  await openSession(state, page, session.id);
  const row = page.locator(`[data-session="${session.id}"]`);
  const firstReply = "Reply before compaction.";
  await state.queue([firstReply]);
  await prompt(page, "First prompt before compaction");
  await expect(page.locator('[data-message][data-role="assistant"]'))
    .toContainText(firstReply);
  await expect(row).toHaveAttribute("data-status", "idle");

  await state.queue(["## Objective\n\nA summary between prompts."]);
  await sessionContext(
    page,
    `[data-session="${session.id}"]`,
    "session.compact",
  );
  const compaction = compactionBoundary(state);
  await expect(page.locator(compaction.title)).toHaveText(compaction.completed);
  await expect(row).toHaveAttribute("data-status", "idle");

  const nextPrompt = "Second prompt after compaction";
  await state.queue(["Reply after compaction."]);
  await prompt(page, nextPrompt);
  await expectCompactionBetween(state, page, firstReply, nextPrompt);
  await expect(row).toHaveAttribute("data-status", "idle");
  await page.reload();
  await expectCompactionBetween(state, page, firstReply, nextPrompt);
});
