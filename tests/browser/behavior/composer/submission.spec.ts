// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { send } from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt, reply } from "../../pages/composer.ts";
import {
  revealAcquired,
  revealTool,
  shellRun,
} from "../../pages/transcript.ts";

test.use({ profile: "composer-submission" });
for (const path of ["normal", "shell", "slash", "palette"] as const) {
  test(`composer.${path}-submission-promotes-once-and-persists-success`, {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: `Submit ${path}`,
    });
    const frames = await wire(page);
    await openSession(state, page, session.id);
    await expect(
      page.locator('[data-tab="discovered"][aria-selected=true]'),
    ).toBeVisible();
    await expect.poll(() =>
      frames.sent.some(({ frame }) => frame.method === "sessions.seen")
    ).toBe(true);
    expect(
      (await state.product("projects.list", {})).find((project) =>
        project.directory === state.directory
      ),
    ).toBeUndefined();
    const before = Date.now(), start = frames.sent.length;
    // Prompt-ledger plan (D119): on opencode 2.x a command has no message ID
    // OTK can match. It ran, so its record is Started: nothing offers to
    // check or send it again, and native's message is its bubble.
    const unidentified = state.controller.info!.version.startsWith("2.") &&
      (path === "slash" || path === "palette");
    for (let turn = 0; turn < 2; turn++) {
      const text = `Submission ${path} turn ${turn} completed.`;
      if (path !== "shell") {
        await state.queue([text]);
      }
      if (path === "palette") {
        await page.keyboard.press("Control+k");
        await page.locator("input[name=command-search]").fill(
          "Submission owner probe",
        );
        await page.locator('[data-command="server.command:probe"]').click();
        await expect(page.locator("dialog[open]")).toHaveCount(0);
      } else {
        if (path === "shell") {
          await prompt(page).press("!");
          await expect(page.locator(".otk-prompt > label")).toHaveText("Shell");
        }
        await prompt(page).fill(
          path === "shell"
            ? `printf 'SUBMISSION-SHELL-${turn}'`
            : path === "slash"
            ? `/probe turn-${turn}`
            : `SUBMISSION-NORMAL-${turn}`,
        );
        await send(page).click();
        await expectPrompt(prompt(page), "");
      }
      if (path === "shell") {
        const shellRecord = `${
          shellRun(state, "completed")
        }:has([title*="SUBMISSION-SHELL-${turn}"])`;
        // D74: V2's background shell stays in the transcript; V1's bash is Work.
        if (state.controller.info!.version.startsWith("2.")) {
          if (turn === 0) await revealAcquired(page, shellRecord);
          // This already-open interval admits the next shell independently.
          // Wait for the exact new run, not the first publication of its kind.
          await expect(page.locator(shellRecord)).toBeVisible();
        } else await revealTool(page, shellRecord);
        await expect(
          page.locator(shellRun(state, "completed")).filter({
            hasText: `SUBMISSION-SHELL-${turn}`,
          }),
        ).toBeVisible();
      } else await reply(state, page, session.id, text);
      // Axiom 4 correction (user feedback on landing 1): a prompt that
      // started shows no delivery label; "Started" told the person nothing.
      await expect(page.locator("[data-role=user] .otk-send-meta"))
        .toHaveCount(0);
      if (unidentified) {
        await expect(
          page.getByRole("button", { name: "Check send", exact: true }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Send again", exact: true }),
        ).toHaveCount(0);
      }
      if (unidentified && path === "slash" && turn === 0) {
        for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
          await state.product("prefs.set", { key: "theme", value: theme });
          await expect(page.locator("html")).toHaveAttribute(
            "data-otk-theme",
            theme,
          );
          await info.attach(`command-started-${theme}`, {
            body: await page.screenshot({ fullPage: true }),
            contentType: "image/png",
          });
        }
      }
      const tasks = await state.product("tasks.list", {
        directory: state.directory,
      });
      expect(tasks).toHaveLength(0);
      await expect(
        page.locator(
          '[data-tab="discovered"][aria-selected=true]',
        ),
      ).toBeVisible();
      await expect(
        page.locator(`[data-tab="${session.id}"]`),
      ).toHaveCount(0);
      const sent = frames.sent.slice(start).map(({ frame }) => frame);
      // Addendum 1: every composer send is one ledger enqueue, by kind.
      const kind = path === "shell"
        ? "shell"
        : path === "normal"
        ? undefined
        : "command";
      expect(sent.filter((frame) => frame.method === "tasks.promote"))
        .toHaveLength(0);
      expect(sent.filter((frame) => frame.method === "tasks.create"))
        .toHaveLength(0);
      expect(
        sent.filter((frame) =>
          frame.method === "session.outbox.enqueue" &&
          (frame.params as { kind?: string } | undefined)?.kind === kind
        ),
      ).toHaveLength(turn + 1);
      await expect.poll(() =>
        frames.sent.slice(start).filter(({ frame }) =>
          frame.method === "projects.visit"
        ).length
      ).toBe(turn + 1);
    }
    const project = (await state.product("projects.list", {})).find((project) =>
      project.directory === state.directory
    )!;
    expect(project.lastVisit).toBeGreaterThanOrEqual(before);
    await page.reload();
    await expect(
      page.locator(
        '[data-tab="discovered"][aria-selected=true]',
      ),
    ).toBeVisible();
    await expect(
      page.locator(`[data-crumb="${session.id}"][aria-current=page]`),
    ).toBeVisible();
    await expect(prompt(page)).toBeVisible();
  });
}
