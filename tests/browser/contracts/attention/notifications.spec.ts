// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { notificationTest as test } from "../../fixtures/notifications.ts";
import { openSession } from "../../fixtures/wire.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
} from "../../pages/notice-geometry.ts";
import {
  closeSettings,
  reply,
  seed,
  settings,
  tool,
} from "../../pages/attention.ts";
import {
  badge,
  focusNotifications,
  hideNotifications,
  instrumentNotificationAudio,
  instrumentNotifications,
  notes,
  toast,
  tones,
} from "../../pages/notifications.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { settledNativeReply } from "../../pages/transcript.ts";

async function finish(
  state: TestState,
  id: string,
  text = "Background completed",
) {
  await state.queue([text]);
  // Prompt admission is a bounded native call, not a whole model turn. Join
  // the exact completed reply separately while the target stays in background.
  await state.native(`/session/${id}/prompt_async`, "POST", {
    agent: "build",
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: "Run notification completion" }],
  });
  const replyID = await settledNativeReply(state, id, text);
  const history = await state.native<{
    info: { id: string; error?: unknown };
    parts: { type: string; text?: string }[];
  }[]>(`/session/${id}/message`);
  const completion = history.find(({ info }) => info.id === replyID)!;
  expect(completion).toMatchObject({
    info: {
      role: "assistant",
      finish: "stop",
      time: { completed: expect.any(Number) },
    },
  });
  expect(completion.info.error).toBeUndefined();
  const texts = completion.parts.filter((part) => part.type === "text")
    .map((part) => part.text);
  expect(texts).toEqual([text]);
}
test.use({ profile: "contract-attention-native" });
test(
  "attention.notification-real-granted-tag-replacement-default-action-focus-retraction",
  { tag: ["@attention", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const a = await seed(state, "Open A"),
      b = await seed(state, "Background B"),
      c = await seed(state, "Background C");
    await state.product("tasks.create", {
      directory: state.directory,
      name: "User-facing notifications",
      sessions: [b.id],
    });
    await instrumentNotifications(page);
    await page.context().grantPermissions(["notifications"], {
      origin: state.url,
    });
    await openSession(state, page, a.id);
    await focusNotifications(page);
    const projectName = await page.locator(
      `[data-project=${
        JSON.stringify(state.directory)
      }] .otk-sidebar-title-text`,
    ).textContent();
    await settings(page);
    await page.locator('input[name="notify.os"]').click();
    await expect(page.locator('input[name="notify.os"]')).toBeChecked();
    await expect.poll(() => notes(page, "permissionRequests")).toBe(1);
    await closeSettings(page);
    await promptBox(page).fill("Keep OS draft");
    const restore = await hideNotifications(page);
    await finish(state, b.id);
    await expect.poll(() => notes(page, "notes.length")).toBe(1);
    expect(await notes(page, "notes[0].options.body")).toBe(
      `${projectName} · User-facing notifications · Background B`,
    );
    await badge(page, 1);
    await finish(state, b.id, "Replacement completed");
    await expect.poll(() => notes(page, "notes.length===2&&notes[0].closed"))
      .toBe(true);
    expect(await notes(page, "notes.map(n=>n.options.tag)")).toEqual([
      `local/${b.id}`,
      `local/${b.id}`,
    ]);
    await badge(page, 1);
    await finish(state, c.id);
    await expect.poll(() => notes(page, "notes.length")).toBe(3);
    await expect(page.locator(".otk-toast")).toHaveCount(0);
    await badge(page, 2);
    await restore();
    await expect.poll(() => notes(page, "notes.every(n=>n.closed)")).toBe(true);
    await notes(
      page,
      "notes[1].instance.dispatchEvent(new Event('click',{cancelable:true}))",
    );
    await expect(page).toHaveURL(new RegExp(`${b.id}$`));
    await badge(page, 1);
    await openSession(state, page, a.id);
    await expectPrompt(promptBox(page), "Keep OS draft");
    await openSession(state, page, b.id);
    await reply(page, b.id, "Replacement completed");
    await expect.poll(() => notes(page, "notes.every(n=>n.closed)")).toBe(true);
    await badge(page, 1);
    await openSession(state, page, c.id);
    await badge(page, 0);
  },
);
test(
  "attention.notification-denied-permission-persists-blocked-and-hidden-toast-fallback",
  { tag: ["@attention", "@isolated"] },
  async ({ isolatedState: state, page }, info) => {
    const a = await seed(state, "Open A"),
      b = await seed(state, "Denied background");
    await instrumentNotifications(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Browser.setPermission", {
      origin: state.url,
      permission: { name: "notifications" },
      setting: "denied",
    });
    await cdp.detach();
    await openSession(state, page, a.id);
    expect(await page.evaluate(() => "notificationAudioEvidence" in globalThis))
      .toBe(false);
    await focusNotifications(page);
    await settings(page);
    const browserControl = page.locator('input[name="notify.os"]');
    await browserControl.scrollIntoViewIfNeeded();
    const neighbours = await noticeGeometry(page, [
      ".otk-notification-settings",
      'input[name="notify.os"]',
      'input[name="notify.sound"]',
    ]);
    await browserControl.click();
    await expect.poll(() => notes(page, "permissionRequests")).toBe(1);
    await expect(page.locator('input[name="notify.os"]')).toBeChecked();
    await expect(page.locator('input[name="notify.os"]'))
      .toHaveAccessibleDescription(
        /Blocked by browser/,
      );
    await expectNoticeGeometry(page, neighbours);
    await page.reload();
    await focusNotifications(page);
    await settings(page);
    await expect(page.locator('input[name="notify.os"]')).toBeChecked();
    await expect(page.locator('input[name="notify.os"]'))
      .toHaveAccessibleDescription(
        /Blocked by browser/,
      );
    await closeSettings(page);
    const restore = await hideNotifications(page);
    await finish(state, b.id);
    const note = page.locator(toast(b.id));
    await expect(note).toContainText("Session done");
    await info.attach("notification-completion", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    expect(await notes(page, "notes.length")).toBe(0);
    await restore();
    await note.getByRole("button", {
      name: "Dismiss notification",
      exact: true,
    }).click();
    await expect(note).toHaveCount(0);
    await badge(page, 1);
    await openSession(state, page, b.id);
    await badge(page, 0);
  },
);
test("attention.notification-unavailable-real-constructor-falls-back-in-page", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const a = await seed(state, "Open A"),
    b = await seed(state, "Unavailable background");
  await instrumentNotifications(page, true);
  await page.context().grantPermissions(["notifications"], {
    origin: state.url,
  });
  await openSession(state, page, a.id);
  await focusNotifications(page);
  await settings(page);
  await page.locator('input[name="notify.os"]').click();
  await expect(page.locator('input[name="notify.os"]')).toBeChecked();
  await closeSettings(page);
  const restore = await hideNotifications(page);
  await finish(state, b.id);
  await expect(page.locator(toast(b.id))).toBeVisible();
  await restore();
  await settings(page);
  await expect(page.locator('input[name="notify.os"]'))
    .toHaveAccessibleDescription(
      /unavailable/,
    );
});
test(
  "attention.notification-real-web-audio-gesture-graphs-frequencies-analyser-and-reload",
  { tag: ["@attention", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const a = await seed(state, "Open A"),
      b = await seed(state, "Sound background");
    await instrumentNotificationAudio(page);
    await openSession(state, page, a.id);
    await focusNotifications(page);
    expect(await tones(page, "contexts.length")).toBe(0);
    await settings(page);
    await page.locator('input[name="notify.sound"]').click();
    await expect(page.locator('input[name="notify.sound"]')).toBeChecked();
    await closeSettings(page);
    await expect.poll(() =>
      tones(page, "contexts.length===1&&contexts[0].context.state==='running'")
    ).toBe(true);
    await expect.poll(() => tones(page, "contexts[0].captureReady")).toBe(true);
    await finish(state, b.id);
    await expect.poll(() =>
      tones(page, "audio.length===2&&audio.every(n=>n.peaks.length>0)")
    ).toBe(true);
    expect(await tones(page, "audio.map(n=>n.frequency)")).toEqual([660, 880]);
    await tool(state, "bash", {
      command: "echo audio-input",
      description: "Audio input",
    });
    await state.product("session.prompt", {
      sessionID: b.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Input tone probe" }],
    });
    await expect.poll(() =>
      tones(page, "audio.length===5&&audio.every(n=>n.peaks.length>0)")
    ).toBe(true);
    expect(await tones(page, "audio.slice(2).map(n=>n.frequency)")).toEqual([
      880,
      660,
      880,
    ]);
    expect(
      await tones(
        page,
        "contexts.every(n=>n.gesture)&&audio.every(n=>n.state==='running'&&n.peaks.some(hz=>Math.abs(hz-n.frequency)<30))",
      ),
    ).toBe(true);
    // Join the real blocked tool before teardown so no scripted response is dropped.
    const pending = await state.product("permission.list", { sessionID: b.id });
    await state.product("permission.reply", {
      sessionID: b.id,
      requestID: pending[0].id,
      optionId: "reject",
    });
    await page.reload();
    await focusNotifications(page);
    await settings(page);
    await expect(page.locator('input[name="notify.sound"]')).toBeChecked();
  },
);
