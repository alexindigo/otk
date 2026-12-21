// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  openWork,
  prompt,
  toolScript,
  workPanel,
} from "../../pages/transcript.ts";

test(
  "messages.run-status from the native provider to the footer and Work log",
  {
    tag: ["@messages", "@isolated"],
  },
  async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Native run status",
    });
    await openSession(state, page, session.id);
    const transcript = page.locator(".otk-messages");
    const footer = transcript.locator(".otk-reply-end");
    const retry = footer.locator('[aria-label="Retrying (attempt 2)"]');
    const failed = footer.locator('[aria-label^="Failed:"]');
    const attemptRows = workPanel(page).getByRole("group", {
      name: "Run attempts",
    });
    const queueFailure = (
      status: 403 | 503,
      message: string,
      retryAfter?: number,
    ) =>
      state.controller.call("queueScript", {
        lease: state.lease.lease,
        chunks: [],
        failure: { status, message, retryAfter },
      });
    const capture = async (name: string) => {
      await info.attach(name, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    };

    await queueFailure(503, "The provider is briefly unavailable", 8);
    await state.queue(["The provider recovered."]);
    await prompt(page, "Recover this run");
    await expect(retry).toHaveCount(1);
    await expect(retry).toBeVisible();
    await expect(retry).not.toHaveAttribute("role", "alert");
    await expect(failed).toHaveCount(0);
    await page.reload();
    await expect(retry).toHaveCount(1);
    await expect(retry).toBeVisible();
    await capture("retry-after-reload");
    const recovered = transcript.locator('[data-role="assistant"]').filter({
      hasText: "The provider recovered.",
    });
    await expect(recovered).toBeVisible({ timeout: 25_000 });
    await expect(retry).toHaveCount(0);
    await expect(transcript).not.toContainText(
      /running session failed|retry scheduled|briefly unavailable|\b1 failed\b/i,
    );
    await expect(failed).toHaveCount(0);
    await openWork(recovered);
    const recoveredAttempt = attemptRows.getByRole("button", {
      name: "Attempt 1",
      exact: true,
    });
    await expect(recoveredAttempt).toBeVisible();
    await expect(attemptRows).toContainText(
      "The provider is briefly unavailable",
    );
    await expect(attemptRows.locator("[data-native-record]")).toHaveCount(1);
    if (
      await recoveredAttempt.getAttribute("aria-expanded") === "false"
    ) await recoveredAttempt.click();
    const source = attemptRows.getByRole("button", {
      name: "Source",
      exact: true,
    });
    await expect(source).toBeVisible();
    if (await source.getAttribute("aria-expanded") === "false") {
      await source
        .click();
    }
    await expect(attemptRows.locator("pre")).toContainText(
      "The provider is briefly unavailable",
    );
    await capture("recovered-work-log-source");

    await queueFailure(503, "First attempt lost its connection");
    await queueFailure(403, "The provider refused the final attempt");
    await prompt(page, "Fail both attempts in this run");
    await expect(failed).toHaveCount(1, { timeout: 25_000 });
    await expect(failed).toContainText("Failed:");
    await expect(failed).toContainText(
      "The provider refused the final attempt",
    );
    await expect(failed.getByRole("button", { name: "Details" })).toBeVisible();
    await expect(failed.getByRole("button", { name: /retry|resend/i }))
      .toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await expect(workPanel(page).getByRole("button", { name: "Show reply" }))
      .toContainText("Fail both attempts in this run");
    const rows = attemptRows.locator("[data-native-record]");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Attempt 1");
    await expect(rows.nth(0)).toContainText(
      "First attempt lost its connection",
    );
    await expect(rows.nth(1)).toContainText("Attempt 2");
    await expect(rows.nth(1)).toContainText(
      "The provider refused the final attempt",
    );
    for (const label of ["Attempt 1", "Attempt 2"]) {
      const caption = attemptRows.getByRole("button", {
        name: label,
        exact: true,
      })
        .getByText(label, { exact: true });
      await expect(caption).toBeVisible();
      expect(await caption.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1);
    }
    await capture("terminal-attempts");

    await toolScript(state, "read", {
      filePath: `${state.directory}/missing-step.txt`,
    }, "Continued after the step error.");
    await prompt(page, "Finish despite the failed read step");
    const continued = transcript.locator('[data-role="assistant"]').filter({
      hasText: "Continued after the step error.",
    });
    await expect(continued).toBeVisible();
    await expect(continued.locator(".otk-reply-end [aria-label^='Failed:']"))
      .toHaveCount(0);
    const stepWork = await openWork(continued);
    await expect(stepWork.locator("[data-work-run].is-failed")).toBeVisible();
    await expect(stepWork.getByRole("group", { name: "Run attempts" }))
      .toHaveCount(0);
    await capture("successful-run-with-step-error");
  },
);
