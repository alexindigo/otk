// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, selectionOffsets } from "../../support/prompt.ts";
import {
  expectPrimaryBlocked,
  send as composerSend,
  stop as composerStop,
} from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { pasteText, prompt } from "../../pages/composer.ts";
import { activity } from "../../pages/sessions.ts";
import {
  expandTool,
  openRecord,
  readRecordBody,
  revealTool,
  shellOutput,
  shellRun,
} from "../../pages/transcript.ts";
import {
  composerError,
  rejectedComposerInput,
  reloadComposerError,
} from "../../pages/composer-error.ts";

test.use({ profile: "transport-shell" });
test.describe("running shell roster", () => {
  test.use({ profile: "contract-sessions-default" });
  test(
    "composer.shells.open-list-empties-closes-to-header",
    { tag: ["@composer", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const root = "tstv1-otk";
      await openSession(state, page, root);
      await activity(state, root, "freeze");
      const roster = (action: "hold" | "release") =>
        state.controller.call("scenario", {
          lease: state.lease.lease,
          action,
          target: "header-shells",
        });
      await roster("hold");
      const pill = page.locator(".otk-live-work-trigger");
      await expect(pill).toHaveAccessibleName("Running work: 2 shells");
      await pill.click();
      const list = page.getByRole("list", { name: "Running shells" });
      await expect(list.getByRole("listitem")).toHaveCount(2);
      const rowControl = list.getByRole("button").first();
      await rowControl.focus();
      await expect(rowControl).toBeFocused();

      await roster("release");
      await expect(list).toHaveCount(0);
      await expect(pill).toHaveCount(0);
      await expect(page.locator(".otk-composer-activity")).toBeFocused();

      await roster("hold");
      await expect(pill).toHaveAccessibleName("Running work: 2 shells");
      await expect(pill).toHaveAttribute("aria-expanded", "false");
      await expect(list).toHaveCount(0);
    },
  );
});

test("composer.literal-pasted-bang-and-ordinary-native-typing", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Literal bang",
  });
  await openSession(state, page, session.id);
  await pasteText(page, "!literal");
  await expectPrompt(prompt(page), "!literal");
  expect(
    await selectionOffsets(prompt(page)),
  ).toEqual([8, 8]);
  await page.keyboard.insertText("x");
  await expectPrompt(prompt(page), "!literalx");
  await expect(page.locator(".otk-prompt > label")).toHaveText("Prompt");
});
test("composer.shell-native-output-local-mode-exit-and-real-long-command", {
  tag: ["@composer", "@isolated", "@duration"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Shell",
  });
  await openSession(state, page, session.id);
  await prompt(page).press("!");
  await prompt(page).pressSequentially("echo otk");
  await expect(page.locator(".otk-prompt > label")).toHaveText("Shell");
  await expectPrompt(prompt(page), "echo otk");
  await prompt(page).press("Escape");
  await expect(page.locator(".otk-prompt > label")).toHaveText("Prompt");
  await expectPrompt(prompt(page), "echo otk");
  await prompt(page).press("Home");
  await prompt(page).press("!");
  await prompt(page).press("Enter");
  const isV2 = state.controller.info!.version.startsWith("2.");
  // D74 / wl-5: V2 background shell records stay in the transcript;
  // only V1's tool needs Work acquisition before opening its body.
  const completed = shellRun(state, "completed");
  if (isV2) await openRecord(page, completed);
  else await expandTool(page, completed);
  const output = shellOutput(state, page, "completed");
  await expect(output).toContainText("otk");
  // Negative oracle control: keep the echoed command, remove only its output.
  const body = output;
  const saved = await body.evaluate((element) => {
    const html = element.innerHTML;
    element.replaceChildren();
    return html;
  });
  try {
    await expect(page.locator(shellRun(state, "completed"))).toContainText(
      "echo otk",
    );
    await expect(output).not.toContainText("otk");
  } finally {
    await body.evaluate((element, html) => element.innerHTML = html, saved);
  }
  await expectPrompt(prompt(page), "");
  await expect(page.locator(".otk-permission-dock")).toHaveCount(0);
  await prompt(page).press("!");
  await prompt(page).pressSequentially("sleep 31; echo long-shell-finished");
  await prompt(page).press("Enter");
  if (!isV2) await revealTool(page, shellRun(state, "running"));
  // Join the exact running record, not an earlier completed shell with
  // the same native record kind.
  await expect(page.locator(shellRun(state, "running"))).toBeVisible();
  await expectPrompt(prompt(page), "");
  await expect(composerSend(page)).toHaveAccessibleDescription(
    /Running command/,
  );
  // D106: the same submit control shows Stop until there is a new draft.
  await expect(composerSend(page)).toHaveCount(1);
  await expect(composerSend(page)).toHaveAccessibleName("Stop");
  await expect(composerStop(page)).toBeEnabled();
  await prompt(page).fill("next draft during command");
  await expect(prompt(page)).toBeEditable();
  await expect(page.locator(".otk-composer-dock [role=alert]")).toHaveCount(0);
  // D106: the draft swaps the only control back to Send; the shell is still running.
  await expect(composerSend(page)).toHaveCount(1);
  await expect(composerSend(page)).toHaveAccessibleName("Send");
  await expect(composerStop(page)).toHaveCount(0);
  await expect(page.locator(shellRun(state, "running"))).toBeVisible();
  await expectPrimaryBlocked(
    composerSend(page),
    "Previous message still sending",
  );
  const completedRun = page.locator(completed).filter({
    hasText: "long-shell-finished",
  });
  await expect(completedRun).toBeVisible({ timeout: 60_000 });
  if (isV2) {
    const completedSource = await completedRun.evaluate((element, selector) => {
      const message = element.closest("[data-message]")!,
        row = element.closest("[data-virtual-key]")!;
      return `[data-message=${
        JSON.stringify(message.getAttribute("data-message"))
      }] [data-virtual-key=${
        JSON.stringify(row.getAttribute("data-virtual-key"))
      }] ${selector}`;
    }, completed);
    await readRecordBody(page, completedSource);
  } else {
    const run = await completedRun.evaluate((element) =>
      element.closest("[data-work-run]")!.getAttribute("data-work-run")
    );
    await expandTool(
      page,
      `[data-work-run=${JSON.stringify(run)}] ${completed}`,
    );
  }
  await expect(
    shellOutput(state, page, "completed").filter({
      hasText: "long-shell-finished",
    }),
  ).toBeVisible({ timeout: 60_000 });
  await expectPrompt(prompt(page), "next draft during command");
  await expect(page.locator(".otk-prompt [role=alert]")).toHaveCount(0);
});
test.describe("direct native deferred failure", () => {
  test.use({ profile: "composer-shell-failure" });
  test(
    "composer.deferred-shell-failure-keeps-new-draft-and-reloads-authority",
    { tag: ["@composer", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const session = await state.native<{ id: string; nativeID: string }>(
        "/session",
        "POST",
        {
          title: "Deferred shell failure",
        },
      );
      const frames = await wire(page);
      await openSession(state, page, session.id);
      await prompt(page).fill("keep this draft");
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "fail",
        sessionID: session.nativeID,
      });
      if (state.controller.info!.version.startsWith("2.")) {
        await rejectedComposerInput(
          state,
          page,
          session.id,
          "request.params",
        );
        return;
      }
      await expect(page.locator('[data-native-record$="/request-failure"]'))
        .toHaveCount(2);
      const snapshot = await composerError(state, page, frames, session.id);
      expect(snapshot.error).toMatch(/^Agent not found: "missing-otk-agent"\./);
      await expectPrompt(prompt(page), "keep this draft");
      await reloadComposerError(state, page, frames, session.id, snapshot);
      expect((await state.observe<{ requests: unknown[] }>()).requests)
        .toHaveLength(0);
    },
  );
});
