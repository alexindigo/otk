// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  prompt,
  scrollTranscript,
  toolScript,
} from "../../pages/transcript.ts";
import { chips, messages, pendingChips, upload } from "../../pages/composer.ts";
import { send } from "../../pages/primary-action.ts";
import {
  clickFittedAction,
  contextMenu,
  dismiss,
  pick,
  rightClick,
} from "../../pages/menus.ts";
import type { Locator, Page } from "@playwright/test";
import { archiveFault } from "./archive-fixture.ts";
import { deliveryNoticeAction } from "../../pages/delivery-notice.ts";

const plainReason = "The earlier conversation couldn't be saved.";
const archiveFailure = (page: Page) =>
  page.locator(".otk-toast").filter({ hasText: plainReason });
async function dismissArchiveFailure(page: Page) {
  const toast = archiveFailure(page);
  await expect(toast).toHaveCount(1);
  await toast.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(toast).toHaveCount(0);
}
async function failureDetails(surface: Locator) {
  await expect(surface.locator(".otk-toast-details")).toHaveCount(0);
  await expect(surface).not.toContainText(/localStorage|\bbytes\b|5 MB/);
  await surface.getByRole("button", { name: "Details", exact: true }).click();
  const details = surface.locator(".otk-toast-details");
  await expect(details).toContainText(
    "Check the connection to the server, then Retry, or Keep without a saved copy.",
  );
  await expect(details).toContainText(
    "The server did not confirm a durable copy",
  );
  await expect(details).toContainText(
    "Older saved conversations were not removed",
  );
  await surface.getByRole("button", { name: "Details", exact: true }).click();
}
async function noClippedRecovery(page: Page) {
  const row = page.locator(".otk-composer-notice .otk-fitted-actions");
  const visible = () =>
    row.locator(".otk-overflow-items button:visible")
      .evaluateAll((buttons) =>
        buttons.map((button) => {
          const box = button.getBoundingClientRect(),
            clip = button.closest(".otk-overflow-items")!
              .getBoundingClientRect();
          return {
            text: button.textContent!.trim(),
            fits: button.scrollWidth <= button.clientWidth &&
              box.left >= clip.left - 1 && box.right <= clip.right + 1,
          };
        })
      );
  await expect.poll(
    async () => (await visible()).every((control) => control.fits),
    { message: "All visible recovery controls fit whole after layout settles" },
  ).toBe(true);
  const recovery = copyRecoveryActions(page);
  const keep = recovery.getByRole("button", {
    name: "Keep without a saved copy",
    exact: true,
  });
  if (!await keep.isVisible()) {
    await recovery.getByRole("button", { name: "More actions", exact: true })
      .click();
    await expect(
      page.getByRole("menu").getByRole("menuitem", {
        name: "Keep without a saved copy",
        exact: true,
      }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
}

function copyRecoveryActions(page: Page) {
  // 2.164: a folded action no longer keeps a live button in the row. The
  // recovery row is notice content, separate from the failure's Details.
  return page.locator(
    ".otk-composer-notice .otk-composer-notice-content > .otk-fitted-actions",
  );
}

test.use({
  profile: "revert-native",
  viewport: { width: 1440, height: 1000 },
  timezoneId: "America/Los_Angeles",
});
test("revert.saved-branch-survives-send-and-reload", {
  tag: ["@revert", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const frames = await wire(page);
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Earlier branch",
  });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await openSession(state, page, source.id);
  const exact = "Keep this exact prompt\n  including spacing.";
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 24;
    canvas.getContext("2d")!.fillRect(0, 0, 32, 24);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await upload(page, [{
    name: "earlier.png",
    mime: "image/png",
    bytes: image,
  }]);
  await expect(pendingChips(page)).toHaveCount(0);
  await toolScript(state, "bash", {
    command: "pwd",
    description: "Inspect saved working directory",
  }, "The saved earlier reply.");
  await prompt(page, exact);
  await expect(page.locator(".otk-messages")).toContainText(
    "The saved earlier reply.",
  );
  await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  const outcome = "[data-role=assistant] .otk-message-details > " +
    ".otk-chrome-meta > time[title]";
  await expect(page.locator(outcome)).toHaveAttribute("datetime", /^\d{4}-/);
  const completedAt = (await page.locator(outcome).getAttribute("datetime"))!;
  const oldPrompt = (await messages(state, source.id)).find((m) =>
    m.info.role === "user"
  )!;
  const input = promptBox(page);
  await input.fill("Original unsent draft");
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Restore conversation", exact: true }),
  ).toBeVisible();
  await state.queue(["The replacement reply."]);
  await prompt(page, "Replacement prompt");
  await expect(page.locator(".otk-messages")).toContainText(
    "The replacement reply.",
  );
  expect(
    (await messages(state, source.id)).some((m) =>
      m.info.id === oldPrompt.info.id
    ),
  ).toBe(false);
  await rightClick(page, ".otk-messages");
  await pick(page, "Saved conversation copies (1)");
  const saved = page.getByRole("region", {
    name: "Saved earlier branch",
    exact: true,
  });
  const capture = async (phase: string) => {
    for (
      const [name, id] of [["dark", "otk-dark"], ["linen", "otk-light"], [
        "stone",
        "otk-light-stone",
      ]]
    ) {
      await state.product("prefs.set", { key: "theme", value: id });
      await expect(page.locator("html")).toHaveAttribute("data-otk-theme", id);
      await saved.locator(".otk-saved-header").scrollIntoViewIfNeeded();
      if (phase === "saved") {
        const top =
          (await saved.locator(".otk-saved-toolbar").boundingBox())!.y;
        await saved.locator(".otk-saved-message").last()
          .scrollIntoViewIfNeeded();
        expect(
          Math.abs(
            (await saved.locator(".otk-saved-toolbar").boundingBox())!.y - top,
          ),
        ).toBeLessThan(1);
        await expect(
          saved.getByRole("heading", {
            name: "Saved earlier branch",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          saved.getByRole("button", {
            name: "Back to live conversation",
            exact: true,
          }),
        ).toBeVisible();
      }
      await page.screenshot({
        path: test.info().outputPath(`rv2-${phase}-${name}.png`),
        fullPage: true,
      });
    }
  };
  await expect(saved).toBeVisible();
  await expect(saved).toContainText(
    "You can read this copy and reuse its prompts.",
  );
  await expect(saved).toContainText("Files are not restored");
  await expect(saved).toContainText("The saved earlier reply.");
  const savedTool = saved.locator('[data-tool="bash"]').filter({
    hasText: "Inspect saved working directory",
  });
  await expect(savedTool).toBeVisible();
  await savedTool.locator(".otk-tool-toggle").click();
  await expect(savedTool.locator(".otk-tool-body")).toBeVisible();
  await savedTool.locator(".otk-tool-toggle").click();
  await expect(saved.locator(".otk-work-strip")).toHaveCount(0);
  // Scoped facts may explicitly explain unknown captured timing. A saved
  // reply footer must still never borrow a live fallback or digest state.
  // WP6 moves the separate agent disclosure into the footer; only the
  // persistent outcome clock must retain the live reply's captured instant.
  await expect(saved.locator(outcome)).toHaveAttribute("datetime", completedAt);
  await saved.locator(".otk-reply-start .otk-entity-pill").hover();
  await expect(saved.locator(".otk-entity-facts")).toContainText("This reply");
  await expect(saved).not.toContainText(
    /Digesting|streaming|response in progress/,
  );
  await expect(saved.getByRole("status")).toHaveCount(0);
  await expect(saved.locator('[data-message-command="prompt.revert"]'))
    .toHaveCount(0);
  await input.fill("New draft to keep");
  await saved.getByRole("button", { name: "Reuse prompt", exact: true })
    .click();
  await expectPrompt(input, "New draft to keep");
  await capture("choice");
  await page.getByRole("button", { name: "Use saved prompt", exact: true })
    .click();
  await expectPrompt(input, exact);
  await expect(chips(page)).toHaveCount(1);
  await capture("saved");
  await expect(saved).toContainText("Saved prompt: Keep this exact prompt");
  await expect(saved).not.toContainText("saved prompt:");
  await page.reload();
  await expect(page.locator(".otk-messages")).toContainText(
    "The replacement reply.",
  );
  await rightClick(page, ".otk-messages");
  await pick(page, "Saved conversation copies (1)");
  await expect(saved).toContainText("New draft to keep");
  // The saved reader starts at the top after reload. Acquire its nested
  // metadata window through the saved pane, not the live transcript.
  await saved.locator(".otk-saved-messages").hover();
  await page.mouse.wheel(0, 2_000);
  await expect(saved).toContainText("The saved earlier reply.");
  await expect(saved.locator(outcome)).toHaveAttribute("datetime", completedAt);
  await saved.locator(".otk-reply-start .otk-entity-pill").hover();
  await expect(saved.locator(".otk-entity-facts")).toContainText("This reply");
  await expect(saved).not.toContainText(
    /Digesting|streaming|response in progress/,
  );
  await saved.getByRole("button", { name: "Reuse prompt", exact: true })
    .click();
  await expectPrompt(input, exact);
  await expect(chips(page)).toHaveCount(1);
  const remove = saved.getByRole("button", {
    name: "Delete saved branch",
    exact: true,
  });
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "savedBranches.delete"
  );
  try {
    await remove.click();
    await expect(remove).toHaveAttribute("aria-busy", "true");
    await expect(remove).toBeDisabled();
    await expect(saved).toBeVisible();
    await expect.poll(() => frames.held.length).toBe(1);
  } finally {
    frames.release();
  }
  await expect(saved).toHaveCount(0);
  await rightClick(page, ".otk-messages");
  await expect(
    contextMenu(page).getByRole("menuitem", {
      name: /Saved conversation copies/,
    }),
  ).toHaveCount(0);
  await dismiss(page);
  await expect(page.locator(".otk-messages")).toContainText(
    "The replacement reply.",
  );
  await state.queue(["The earlier prompt ran again."]);
  await input.focus();
  await expect(send(page)).toBeEnabled();
  await input.press("Enter");
  await expect(page.locator(".otk-messages")).toContainText(
    "The earlier prompt ran again.",
  );
  const rerun = (await messages(state, source.id)).filter((m) =>
    m.info.role === "user"
  ).at(-1)!;
  expect(rerun.parts.find((p) => p.type === "text")?.text).toBe(exact);
  expect(rerun.parts.find((p) => p.type === "file")?.url).toBe(
    `data:image/png;base64,${image}`,
  );
});

test("revert.restore-retains-both-edited-drafts-across-reload", {
  tag: ["@revert", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Edited revert draft",
  });
  await openSession(state, page, source.id);
  await state.queue(["Restored native reply."]);
  await prompt(page, "The earlier prompt");
  await expect(page.locator(".otk-messages")).toContainText(
    "Restored native reply.",
  );
  await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  const input = promptBox(page);
  await input.fill("Original draft before revert");
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  const restore = page.getByRole("button", {
    name: "Restore conversation",
    exact: true,
  });
  await expect(restore).toBeVisible();
  await input.fill("Current edited draft");
  await restore.click();
  await expect(page.locator(".otk-messages")).toContainText(
    "Restored native reply.",
  );
  await expectPrompt(input, "Current edited draft");
  await expect(
    page.getByRole("button", { name: "Use saved draft", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Keep current draft", exact: true })
    .click();
  await expectPrompt(input, "Current edited draft");
  await page.reload();
  await expect(page.locator(".otk-messages")).toContainText(
    "Restored native reply.",
  );
  await rightClick(page, ".otk-messages");
  await pick(page, "Saved conversation copies (1)");
  const saved = page.getByRole("region", {
    name: "Saved earlier branch",
    exact: true,
  });
  await expect(saved).toContainText("Original draft before revert");
  await expect(saved).toContainText("Current edited draft");
  await saved.getByRole("button", {
    name: "Use draft: Before revert",
    exact: true,
  }).click();
  await expectPrompt(input, "Current edited draft");
  await page.getByRole("button", { name: "Use saved draft", exact: true })
    .click();
  await expectPrompt(input, "Original draft before revert");
});

test(
  "revert.quota-failure-is-one-actionable-failure-and-keeps-native-history",
  {
    tag: ["@revert", "@messages", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const archive = await archiveFault(page);
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "Quota-protected branch",
    });
    await openSession(state, page, source.id);
    await state.queue(["The original reply remains."]);
    await prompt(page, "Keep this original prompt");
    await expect(page.locator(".otk-messages")).toContainText(
      "The original reply remains.",
    );
    await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
      "data-status",
      "idle",
    );
    archive.fail("savedBranches.capture");
    await page.locator(".otk-user-bubble").focus();
    await page.locator('[data-message-command="prompt.revert"]').click();
    await page.getByRole("button", { name: "Confirm revert", exact: true })
      .click();
    const group = page.locator(".otk-revert-group");
    const alert = archiveFailure(page);
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(group).toContainText("Reverted from");
    await expect(group).toHaveAttribute("data-phase", "failed");
    await expect(group).not.toContainText("Quota-protected branch");
    await expect(group.locator(".otk-failure-target")).toHaveCount(0);
    await expect(group).not.toContainText(plainReason);
    await expect(group.getByRole("button", { name: "Retry", exact: true }))
      .toBeVisible();
    await expect(alert).not.toContainText(/localStorage|\bbytes\b|5 MB/);
    await group.locator(".otk-record-group-toggle").click();
    await expect(group.locator(".otk-revert-reason")).toHaveCount(0);
    await expect(alert).toContainText(plainReason);
    await page.setViewportSize({ width: 760, height: 1000 });
    await expect(group.locator(".otk-revert-reason")).toHaveCount(0);
    await expect(alert).toContainText(plainReason);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await failureDetails(alert);
    expect(
      (await state.product("session.get", { sessionID: source.id })).revert,
    ).toBeTruthy();
    // Preservation gates destructive Send, not reversible Revert dispatch.
    // Addendum 8: a failed browser capture alone does not stop the server
    // preserving the branch. Take away its capture scope for the consent case.
    archive.omitSendScope();
    const input = promptBox(page);
    await input.fill("Replacement blocked by quota");
    await input.press("Enter");
    const choice = page.locator('[data-role="user"]').filter({
      hasText: "Replacement blocked by quota",
    });
    await expect(choice).toHaveCount(1);
    await expect(choice).toContainText("Earlier conversation not saved");
    const identity = await choice.getAttribute("data-message");
    await expectPrompt(input, "");
    await page.reload();
    await expect(choice).toHaveAttribute("data-message", identity!);
    await expect(await deliveryNoticeAction(choice, "Send anyway"))
      .toBeVisible();
    await page.keyboard.press("Escape");
    expect(
      (await state.product("session.get", { sessionID: source.id })).revert,
    ).toBeTruthy();
    expect(
      (await messages(state, source.id)).some((m) =>
        m.parts.some((p) =>
          p.type === "text" && p.text === "Keep this original prompt"
        )
      ),
    ).toBe(true);
    expect(
      (await messages(state, source.id)).some((m) =>
        m.parts.some((p) =>
          p.type === "text" && p.text === "Replacement blocked by quota"
        )
      ),
    ).toBe(false);
    await (await deliveryNoticeAction(choice, "Edit")).click();
    await expect(choice).toHaveCount(0);
    await expectPrompt(input, "Replacement blocked by quota");
  },
);

test("revert.restore-copy-failure-offers-retry-and-explicit-unsaved-choice", {
  tag: ["@revert", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const archive = await archiveFault(page);
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Restore copy recovery",
  });
  await openSession(state, page, source.id);
  await state.queue(["Retained native reply."]);
  await prompt(page, "Retained original prompt");
  await expect(page.locator(".otk-messages")).toContainText(
    "Retained native reply.",
  );
  await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  archive.fail();
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  const group = page.locator(".otk-revert-group");
  await expect(group).toHaveAttribute("data-phase", "failed");
  await expect(group).not.toContainText("replacement was not sent");
  const input = promptBox(page);
  await input.fill("Keep this edited replacement");
  await page.getByRole("button", { name: "Restore conversation", exact: true })
    .click();
  await expect(group).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Keep without a saved copy",
      exact: true,
    }),
  ).toBeVisible();
  const toast = archiveFailure(page);
  await expect(toast).toContainText(
    "Saving the earlier conversation",
  );
  await expect(toast).toContainText(
    plainReason + " The conversation was restored.",
  );
  await expect(toast).not.toContainText(
    "replacement was not sent",
  );
  await expectPrompt(input, "Keep this edited replacement");
  await expect(page.locator(".otk-composer-notice")).not.toContainText(
    /\bRestore\b/,
  );
  await failureDetails(toast);
  for (
    const [theme, id] of [["dark", "otk-dark"], ["linen", "otk-light"], [
      "stone",
      "otk-light-stone",
    ]]
  ) {
    await state.product("prefs.set", { key: "theme", value: id });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", id);
    const geometry = await page.evaluate(() => {
      const messages = document.querySelector(".otk-messages")!
        .getBoundingClientRect();
      const notice = document.querySelector(".otk-composer-notice")!
        .getBoundingClientRect();
      const prompt = document.querySelector(".otk-prompt")!
        .getBoundingClientRect();
      const controls = Array.from(
        document.querySelectorAll(".otk-composer-notice button"),
      )
        .filter((button) =>
          (button as HTMLElement).offsetParent &&
          ["Retry", "Keep without a saved copy"].includes(
            button.textContent!.trim(),
          )
        )
        .map((button) => button.getBoundingClientRect());
      return {
        transcriptGap: notice.top - messages.bottom,
        promptGap: prompt.top - notice.bottom,
        centers: controls.map((box) => box.y + box.height / 2),
      };
    });
    expect(geometry.transcriptGap).toBeGreaterThanOrEqual(-1);
    expect(geometry.promptGap).toBeGreaterThanOrEqual(-1);
    expect(geometry.centers).toHaveLength(2);
    expect(Math.abs(geometry.centers[0] - geometry.centers[1])).toBeLessThan(
      0.5,
    );
    await page.screenshot({
      path: test.info().outputPath(`restore-copy-failure-${theme}.png`),
      fullPage: true,
    });
  }
  // D87's overlay may be dismissed without consuming the copy recovery.
  await dismissArchiveFailure(page);
  await page.setViewportSize({ width: 760, height: 1000 });
  await noClippedRecovery(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    page.getByRole("button", {
      name: "Keep without a saved copy",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", {
    name: "Keep without a saved copy",
    exact: true,
  }).click();
  await expect(
    page.getByRole("button", {
      name: "Keep without a saved copy",
      exact: true,
    }),
  ).toHaveCount(0);
  await expectPrompt(input, "Keep this edited replacement");
  await expect(page.locator(".otk-messages")).toContainText(
    "Retained native reply.",
  );
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expect(group).toHaveAttribute("data-phase", "failed");
  await input.fill("Keep this edited replacement");
  await page.getByRole("button", { name: "Restore conversation", exact: true })
    .click();
  await expect(group).toHaveCount(0);
  const restoredNotice = page.locator(".otk-composer-notice");
  await expect(
    restoredNotice.getByRole("button", {
      name: "Keep without a saved copy",
      exact: true,
    }),
  ).toBeVisible();
  archive.recover();
  await restoredNotice.getByRole("button", { name: "Retry", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Keep without a saved copy",
      exact: true,
    }),
  ).toHaveCount(0);
  await expectPrompt(input, "Keep this edited replacement");
  await expect(page.locator(".otk-messages")).toContainText(
    "Retained native reply.",
  );
});

test("revert.dismissed-background-failure-keeps-recovery-and-send-consent", {
  tag: ["@revert", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const archive = await archiveFault(page);
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Background copy recovery",
  });
  await openSession(state, page, source.id);
  await state.queue(["The earlier reply is retained."]);
  await prompt(page, "The earlier prompt is retained");
  await expect(page.locator(".otk-messages")).toContainText(
    "The earlier reply is retained.",
  );
  await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  archive.fail();
  await page.locator(".otk-user-bubble").focus();
  await page.locator('[data-message-command="prompt.revert"]').click();
  await page.getByRole("button", { name: "Confirm revert", exact: true })
    .click();
  await expect(page.locator(".otk-revert-group")).toHaveAttribute(
    "data-phase",
    "failed",
  );
  await page.getByRole("button", { name: "Dismiss revert", exact: true })
    .click();
  const notice = page.locator(".otk-composer-notice");
  await expect(notice.getByRole("button", { name: "Retry", exact: true }))
    .toBeVisible();
  await expect(
    notice.getByRole("button", {
      name: "Keep without a saved copy",
      exact: true,
    }),
  ).toBeVisible();
  await expect(archiveFailure(page)).toContainText(plainReason);
  await failureDetails(archiveFailure(page));
  await expect(archiveFailure(page)).not.toContainText(
    "replacement was not sent",
  );
  await dismissArchiveFailure(page);
  await notice.getByRole("button", {
    name: "Keep without a saved copy",
    exact: true,
  }).click();
  expect((await state.product("session.get", { sessionID: source.id })).revert)
    .toBeTruthy();
  // Addendum 8: browser capture failure does not fault the server's capture.
  // With no usable capture scope, the forward step must instead hold the send.
  archive.omitSendScope();
  const input = promptBox(page);
  const text = "Explicit consent is still required";
  await input.fill(text);
  await input.press("Enter");
  const choice = page.locator('[data-role="user"]').filter({ hasText: text });
  await expect(choice).toHaveCount(1);
  await expect(choice).toContainText("Earlier conversation not saved");
  await expect(await deliveryNoticeAction(choice, "Send anyway")).toBeVisible();
  // Close the overflow menu if it was opened to inspect Send anyway. Edit
  // may live in the same menu and the helper expects its trigger closed.
  if (await page.getByRole("menu").isVisible()) {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
  await expectPrompt(input, "");
  const { requests } = await state.observe<{ requests: unknown[] }>({
    fields: ["requests"],
  });
  expect(receivedPrompt(requests, text)).toBe(false);
  await (await deliveryNoticeAction(choice, "Edit")).click();
  await expect(choice).toHaveCount(0);
  await expectPrompt(input, text);
  expect((await state.product("session.get", { sessionID: source.id })).revert)
    .toBeTruthy();
});

test(
  "revert.narrow-copy-actions-fit-whole-and-overflow-actions-still-restore-and-keep",
  {
    tag: ["@revert", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const archive = await archiveFault(page);
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "Narrow recovery controls",
    });
    await openSession(state, page, source.id);
    await state.queue(["Earlier conversation retained."]);
    await prompt(
      page,
      "Earlier prompt retained " + "with a long preview ".repeat(30),
    );
    await expect(page.locator(".otk-messages")).toContainText(
      "Earlier conversation retained.",
    );
    await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
      "data-status",
      "idle",
    );
    archive.fail();
    await page.locator(".otk-user-bubble").focus();
    await page.locator('[data-message-command="prompt.revert"]').click();
    await page.getByRole("button", { name: "Confirm revert", exact: true })
      .click();
    const group = page.locator(".otk-revert-group");
    await expect(group).toHaveAttribute("data-phase", "failed");
    await expect(
      group.getByRole("button", { name: "Restore conversation", exact: true }),
    ).toBeVisible();
    const input = promptBox(page);
    await input.fill("Keep this narrow draft");
    await page.setViewportSize({ width: 760, height: 1000 });
    // D74 / WL3: leave the foreground sheet before using conversation actions.
    await page.getByRole("button", {
      name: "Back to conversation",
      exact: true,
    })
      .click();
    await expect(input).toBeEditable();
    const header = group.locator(".otk-record-group-heading");
    const fit = () =>
      header.locator(".otk-fitted-actions button:visible").evaluateAll((
        buttons,
      ) =>
        buttons.map((button) => {
          const box = button.getBoundingClientRect(),
            lane = button.closest(".otk-record-group-heading")!
              .getBoundingClientRect();
          return button.scrollWidth <= button.clientWidth &&
            box.left >= lane.left - 1 && box.right <= lane.right + 1;
        })
      );
    await expect.poll(async () => (await fit()).every(Boolean), {
      message: "All visible header controls fit whole after layout settles",
    }).toBe(true);
    await clickFittedAction(header, "Restore conversation");
    await expect(group).toHaveCount(0);
    await scrollTranscript(page, true);
    await expect(page.locator(".otk-messages")).toContainText(
      "Earlier conversation retained.",
    );
    await expectPrompt(input, "Keep this narrow draft");
    // D74 / WL3: a closed sheet returns the conversation's width. Shrink the
    // exposed lane further to force the recovery action into the overflow.
    await dismissArchiveFailure(page);
    await state.product("layout.patch", { leftWidth: 360 });
    await page.setViewportSize({ width: 620, height: 1000 });
    await expect(page.locator(".otk-project-inbox")).toHaveCSS(
      "width",
      "360px",
    );
    await expect(
      copyRecoveryActions(page).getByRole("button", {
        name: "More actions",
        exact: true,
      }),
    ).toBeVisible();
    await noClippedRecovery(page);
    const notice = page.locator(".otk-composer-notice");
    await copyRecoveryActions(page).getByRole("button", {
      name: "More actions",
      exact: true,
    })
      .click();
    await page.getByRole("menuitem", {
      name: "Keep without a saved copy",
      exact: true,
    }).click();
    await expect(notice).toHaveCount(0);
    await expectPrompt(input, "Keep this narrow draft");
  },
);
