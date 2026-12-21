// SPDX-License-Identifier: LGPL-3.0-only
import type { IndexOp, SessionDigest } from "@otk/protocol";
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { prompt, reply, seed } from "../../pages/attention.ts";
import { noticeGeometry, sameRects } from "../../pages/notice-geometry.ts";
import { sessionContext } from "../../pages/sessions.ts";
import { setTextSize } from "../../pages/text-size.ts";

test.use({ profile: "revert-native" });

for (
  const [width, scale, expanded] of [
    [1280, "100", false],
    [760, "125", false],
    [600, "100", false],
    [600, "125", true],
  ] as const
) {
  const pose = expanded ? `${width}-sidebar-${scale}` : width;
  test(`sessions.project-tabs-stay-put-when-fork-usage-arrives-${pose}`, {
    tag: ["@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const session = await seed(
      state,
      expanded
        ? "Release validation and repository dependency inventory"
        : "Fork inset",
    );
    const frames = await wire(page);
    await openSession(state, page, session.id);
    await state.queue(["Fork inset reply"]);
    await prompt(page, "A prompt to fork");
    await reply(page, session.id, "Fork inset reply");

    frames.hold((frame) => carriesForkUsage(frame, session.id));
    try {
      await sessionContext(
        page,
        `[data-session="${session.id}"]`,
        "session.fork",
      );
      await page.getByRole("dialog", { name: "Fork session?", exact: true })
        .getByRole("button", { name: "Fork", exact: true }).click();
      const toasts = page.locator(".otk-toast");
      await expect(page).not.toHaveURL(new RegExp(`${session.id}$`));
      const forkID = new URL(page.url()).hash.split("/").at(-1)!;
      const current = page.locator(`.otk-task-crumbs [data-crumb="${forkID}"]`);
      await expect(current).toBeVisible();
      await expect(toasts).toHaveCount(0);
      await page.setViewportSize({ width, height: 900 });
      await state.product("layout.patch", {
        leftCollapsed: !expanded,
        ...(expanded ? { leftWidth: 200 } : {}),
        rightCollapsed: true,
      });
      await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
        "data-collapsed",
        String(!expanded),
      );
      await setTextSize(state, page, scale);

      const meter = page.locator(".otk-context-meter");
      await expect.poll(() => frames.held.length).toBeGreaterThan(0);
      await expect(meter).toHaveCount(0);
      const before = await headerGeometry(page, "before digest");

      frames.release();
      await expect(meter).toHaveAttribute("data-tokens", /\d+/);
      await expect(toasts).toHaveCount(0);
      const after = await headerGeometry(page, "after digest");
      expect(before.modes.length).toBeGreaterThan(0);
      expect.soft(after.modes, "crumb fitting modes").toEqual(before.modes);
      expect.soft(
        Math.abs(after.boxes[0].height - before.boxes[0].height),
        "header height",
      ).toBeLessThanOrEqual(0.5);
      sameRects(before.boxes, after.boxes);
      if (expanded) await expect(meter).toBeHidden();
      else await expect(meter).toBeVisible();
    } finally {
      frames.release();
    }
  });
}

function hasUsage(digest: Pick<SessionDigest, "last" | "total">): boolean {
  const context = digest.last?.state === "known"
    ? digest.last.value.context
    : undefined;
  return (digest.total?.state === "known" && digest.total.value.cost != null) ||
    !!context &&
      [
        context.input,
        context.output,
        context.reasoning,
        context.cache.read,
        context.cache.write,
      ].every((value) => value !== null);
}

function carriesForkUsage(frame: Frame, sourceID: string): boolean {
  if (frame.t === "index.snapshot") {
    return (frame.entries as { id: string; digest: SessionDigest }[]).some(
      ({ id, digest }) => id !== sourceID && hasUsage(digest),
    );
  }
  if (frame.t !== "index.patch") return false;
  return (frame.ops as IndexOp[]).some((op) =>
    (op.op === "digest" && op.id !== sourceID && hasUsage(op.summary)) ||
    (op.op === "upsert" && op.entry.id !== sourceID &&
      hasUsage(op.entry.digest))
  );
}

async function headerGeometry(page: Page, phase: string) {
  const boxes = await noticeGeometry(page, [
    ".otk-project-tabs",
    ".otk-task-crumbs",
  ]);
  const breadcrumb = await page.locator(".otk-breadcrumb-row").evaluate(
    (row) => {
      const nav = row.querySelector("nav")!;
      return {
        columns: getComputedStyle(row).gridTemplateColumns,
        modes: Array.from(
          nav.querySelectorAll("[data-fit-mode]"),
          (flow) => flow.getAttribute("data-fit-mode"),
        ),
      };
    },
  );
  console.log(JSON.stringify({ phase, boxes, breadcrumb }));
  return { boxes: boxes.map(({ rect }) => rect), modes: breadcrumb.modes };
}
