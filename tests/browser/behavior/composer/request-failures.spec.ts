// SPDX-License-Identifier: LGPL-3.0-only
import {
  expectPrompt,
  promptBox as composerBox,
} from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { scrollTranscript } from "../../pages/transcript.ts";
import { deliveryNoticeAction } from "../../pages/delivery-notice.ts";

test.describe("pre-message rejection", () => {
  test.use({ profile: "composer-request-failure" });
  test("composer.send-rejection-toast-opens-originating-session", {
    tag: ["@messages", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const title = "Configuration rejected in the original conversation";
    const project = "Release project";
    const session = await state.native<{ id: string }>("/session", "POST", {
      title,
    });
    const other = await state.native<{ id: string }>("/session", "POST", {
      title: "Another conversation",
    });
    await state.product("project.update", {
      ...await state.product("project.settings", {
        directory: state.directory,
      }),
      patch: { name: project },
    });
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Send recovery check",
      sessions: [session.id],
    });
    await openSession(state, page, session.id);
    const editor = composerBox(page);
    await editor.fill("Keep this rejected prompt in its own conversation");
    await editor.press("Enter");

    const notice = page.getByRole("alert", { name: /^Sending prompt failed\b/ })
      .filter({ has: page.getByText(project, { exact: true }) });
    const link = notice.getByRole("link", { name: title, exact: true });
    await expect(notice.getByText(project, { exact: true })).toBeVisible();
    await expect(link).toHaveAttribute("href", `#/local/${session.id}`);
    await openSession(state, page, other.id);
    await page.setViewportSize({ width: 600, height: 800 });
    await expect(notice.getByText(project, { exact: true })).toBeInViewport();
    await expect(link).toBeInViewport({ ratio: 1 });
    await expect(notice.getByText("Sending prompt failed", { exact: true }))
      .toBeVisible();
    if (state.controller.info!.version === "2.2.6") {
      await page.screenshot({
        path: info.outputPath("send-rejection-narrow.png"),
      });
    }
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#/local/${session.id}$`));
  });
  test("composer.failed-submit-keeps-draft-and-visible-session-record", {
    tag: ["@messages", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Configuration rejected before send",
    });
    await openSession(state, page, session.id);
    const editor = composerBox(page);
    await editor.fill("Keep this unsent draft intact");
    await editor.press("Enter");
    const failure = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    }).locator('[data-native-record$="/request-failure"]');
    await expect(failure).toHaveCount(1);
    await expect(failure).toBeVisible();
    for (
      const text of [
        "Sending prompt failed",
        "opencode.config.ts",
        "Required",
        "Invalid",
        "HTTP 400",
      ]
    ) await expect(failure).toContainText(text);
    await expect(failure.locator(".otk-failure-target")).toHaveCount(0);
    await expect(failure).not.toContainText(
      "Configuration rejected before send",
    );
    await expect(failure.locator(".otk-failure-recovery")).toHaveCount(0);
    const notice = page.locator(".otk-toast");
    await expect(notice).toHaveCount(1);
    await expect(notice.locator(".otk-toast-title")).toHaveText(
      /^Sending prompt failed\b/,
    );
    await expect(notice).toContainText("opencode.config.ts");
    await expect(page.locator(".otk-composer-notice [role=alert]")).toHaveCount(
      0,
    );
    // D116 and the D87 ruling: the toast links the failure, not the prompt.
    await expectPrompt(editor, "");
    await expect(notice).not.toContainText("Keep this unsent draft intact");
    await expect(
      notice.getByRole("button", { name: "Show error", exact: true }),
    )
      .toBeVisible();
    await expect(notice.getByRole("button", { name: /Edit|Retry|Details/ }))
      .toHaveCount(0);
    await notice.getByRole("button", { name: "Dismiss notification" })
      .click();
    await expect(notice).toHaveCount(0);
    await expect(failure).toHaveCount(1);
    await expectPrompt(editor, "");
    // D116 supersedes the duplicate editable draft from the 2.39 fixture.
    const local = page.locator('[data-role="user"][data-send-state="failed"]');
    await expect(local).toHaveCount(1);
    await scrollTranscript(page, false);
    await expect(local).toContainText("Keep this unsent draft intact");
    await expect(local.locator(".otk-failure-content")).toHaveCount(0);
    await expect(local).toContainText("Not sent");
    await expect(page.locator(".otk-messages .otk-failure-content"))
      .toHaveCount(1);
    await expect(local.getByRole("button", { name: "Retry", exact: true }))
      .toHaveCount(0);
    expect((await state.native<{ info: { role: string } }[]>(
      `/session/${session.id}/message`,
    )).filter((message) => message.info.role === "user")).toHaveLength(0);
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await info.attach(`err5-submit-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    await page.reload();
    await expect(failure).toHaveCount(1);
    await expect(failure).toContainText("opencode.config.ts");
    await expectPrompt(editor, "");
    await (await deliveryNoticeAction(local, "Edit")).click();
    await expect(local).toHaveCount(0);
    await expectPrompt(editor, "Keep this unsent draft intact");
  });
  test("composer.model-rejection-retains-native-suggestions-once", {
    tag: ["@messages", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Rejected model with suggestions",
    });
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "fail",
    });
    await openSession(state, page, session.id);
    const editor = composerBox(page);
    await editor.fill("Keep the model draft");
    await editor.press("Enter");
    const record = page.locator('[data-native-record$="/request-failure"]');
    await expect(record).toHaveCount(1);
    for (const text of ["x/y2", "x/y3", "HTTP 404"]) {
      await expect(record).toContainText(text);
    }
    const notice = page.locator(".otk-toast");
    await expect(notice).toHaveCount(1);
    await expect(notice.locator(".otk-toast-title")).toHaveText(
      /^Sending prompt failed\b/,
    );
    await expect(notice.getByRole("button", { name: "Dismiss notification" }))
      .toBeVisible();
    // D116: the rejected prompt stays in the bubble until Edit.
    await expectPrompt(editor, "");
    await expect(page.locator('[data-role="user"][data-send-state="failed"]'))
      .toContainText("Keep the model draft");
  });
});

test.describe("native accepted failure", () => {
  test.use({ profile: "isolated" });
  test("messages.accepted-bad-model-failure-stays-with-its-turn", {
    tag: ["@messages", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Accepted model failure",
    });
    await wire(
      page,
      (frame) =>
        frame.t === "request" && frame.method === "session.outbox.enqueue"
          ? {
            ...frame,
            params: {
              ...frame.params,
              model: { provider: "fake", model: "scripte" },
            },
          }
          : frame,
    );
    await openSession(state, page, session.id);
    const editor = composerBox(page);
    await editor.fill("This prompt was accepted by the native");
    await editor.press("Enter");
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    const failure = transcript.locator(
      '.otk-reply-end [role="alert"][aria-label^="Failed:"]',
    );
    await expect(failure).toHaveCount(1);
    for (const row of await failure.all()) {
      await expect(row).toBeVisible();
      await expect(row).toContainText("scripte");
    }
    await expect(transcript.locator('[data-native-record$="/request-failure"]'))
      .toHaveCount(0);
    const details = failure.getByRole("button", {
      name: "Details",
      exact: true,
    });
    await expect(details).toBeVisible();
    await expect(failure.getByRole("button", { name: /retry|resend/i }))
      .toHaveCount(0);
    const reasons = await failure.allTextContents();
    await expect(transcript.locator('[data-role="user"]')).toContainText(
      "This prompt was accepted by the native",
    );
    await expectPrompt(editor, "");
    await expect(page.locator(".otk-session-error")).toHaveCount(0);
    const promptBox = await transcript.locator('[data-role="user"]')
      .boundingBox();
    const failureBox = await failure.boundingBox();
    expect(promptBox).not.toBeNull();
    expect(failureBox).not.toBeNull();
    expect(failureBox!.y).toBeGreaterThanOrEqual(
      promptBox!.y + promptBox!.height - 1,
    );
    if (state.controller.info!.version.startsWith("1.")) {
      if (await details.getAttribute("aria-expanded") === "false") {
        await details.click();
      }
      await expect(failure).toContainText("scripted");
      await expect(failure).toContainText("gpt-scripted");
      if (await details.getAttribute("aria-expanded") === "true") {
        await details.click();
      }
    }
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await info.attach(`err5-accepted-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    await page.reload();
    await expect(failure).toHaveCount(1);
    await expect(failure).toHaveText(reasons);
    await expect(page.locator(".otk-session-error")).toHaveCount(0);
    for (const row of await failure.all()) await expect(row).toBeVisible();
  });
});
