// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import type { Locator, Page, WebSocketRoute } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { chips } from "../../pages/composer.ts";
import { expectForwardedPromptHandoff } from "./forwarded-prompt.ts";
import { reloadOutboxProbeIndex } from "./reload-probe.ts";

/** D136 (addendum 6, rule 4): the first build or protocol change upgrades
 * the page by itself and keeps the draft. The same change again finds that
 * upgrade spent: the page shows the notice and never reloads by itself again
 * (no reload loop). Returns the check that no further load happened. */
async function upgradesOnce(
  page: Page,
  prompt: Locator,
  draft: string,
  fault: () => void,
): Promise<() => void> {
  let loads = 0;
  page.on("load", () => loads++);
  await Promise.all([page.waitForEvent("load"), Promise.resolve(fault())]);
  await expectPrompt(prompt, draft);
  await expect(page.locator('[data-connection-state="connected"]').first())
    .toBeVisible();
  const upgraded = loads;
  expect(upgraded).toBe(1);
  fault();
  return () => expect(loads, "a spent upgrade never reloads again").toBe(1);
}

test(
  "transport.reload checkpoint is shared by the badge and stable toast",
  {
    tag: ["@transport", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    let client: WebSocketRoute | undefined;
    await page.routeWebSocket("**/api/ws", (socket) => {
      client = socket;
      socket.connectToServer();
    });
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Held Reload checkpoint",
    });
    await openSession(state, page, session.id);
    const prompt = promptBox(page);
    await prompt.fill("Retained while Reload is pending");
    const noReloadLoop = await upgradesOnce(
      page,
      prompt,
      "Retained while Reload is pending",
      () =>
        client!.send(JSON.stringify({
          t: "error",
          code: "protocol",
          reason: "client-outdated",
          protocol: 999,
          build: "next-test-build",
        })),
    );
    const card = page.locator('.otk-toast[data-kind="server"]');
    const toast = card.getByRole("button", { name: "Reload", exact: true });
    const badge = page.locator(".otk-server-connections").getByRole("button", {
      name: "Reload",
      exact: true,
    });
    await expect(toast).toBeEnabled();
    await expect(badge).toBeEnabled();
    const before = (await card.boundingBox())!;
    let entered!: () => void;
    let release!: () => void;
    const checking = new Promise<void>((resolve) => entered = resolve);
    const held = new Promise<void>((resolve) => release = resolve);
    let checks = 0;
    await page.route("**/api/health", async (route) => {
      checks++;
      entered();
      await held;
      await route.fulfill({ status: 503 });
    });
    try {
      await toast.click();
      await checking;
      for (const control of [toast, badge]) {
        await expect(control).toBeDisabled();
        await expect(control).toHaveAttribute("aria-busy", "true");
      }
      await badge.dispatchEvent("click");
      await expect(card.locator(".otk-server-check-screen")).toHaveCount(0);
      expect((await card.boundingBox())!.width).toBe(before.width);
    } finally {
      release();
    }
    await expect(card).toContainText("Still unreachable. Page not reloaded.");
    await expect(toast).toBeEnabled();
    await expect(badge).toBeEnabled();
    expect(checks).toBe(1);
    const after = (await card.boundingBox())!;
    expect(after.width).toBe(before.width);
    expect(after.x).toBe(before.x);
    await expectPrompt(prompt, "Retained while Reload is pending");
    noReloadLoop();
  },
);

for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
  test(`transport.version-skew-reload preserves unsent work ${theme}`, {
    tag: ["@transport", "@isolated", "@composer"],
  }, async ({ isolatedState: state, page }, info) => {
    await state.product("prefs.set", { key: "theme", value: theme });
    let client: WebSocketRoute | undefined;
    await page.routeWebSocket("**/api/ws", (socket) => {
      client = socket;
      socket.connectToServer();
    });
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Deploy keeps work",
    });
    await openSession(state, page, session.id);
    const prompt = promptBox(page);
    await prompt.fill("This draft must survive the deployment and Reload");
    const noReloadLoop = await upgradesOnce(
      page,
      prompt,
      "This draft must survive the deployment and Reload",
      () =>
        client!.send(
          JSON.stringify({
            t: "error",
            code: "protocol",
            reason: "client-outdated",
            protocol: 999,
            build: "next-test-build",
          }),
        ),
    );
    const status = page.locator(".otk-server-connections");
    await expect(status).toBeVisible();
    const card = page.locator('.otk-toast[data-kind="server"]');
    await expect(card).toContainText("OTK was updated");
    await expect(card).toContainText("This page can't reconnect yet");
    await expect(card.locator(".otk-dot-rail")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Reload", exact: true }))
      .toHaveCount(1);
    await expect(page.locator("body")).not.toContainText("Connecting failed");
    await expect(page.locator("body")).not.toContainText(
      "Reconnecting. Your pending action is kept.",
    );
    const reload = status.getByRole("button", { name: "Reload", exact: true });
    await expect(reload).toBeVisible();
    await expect(reload).toHaveAttribute(
      "aria-description",
      /OTK was updated.*reload this page/,
    );
    const centers = await status.evaluate((element) => {
      const text = element.querySelector(".otk-connection-light")!
        .getBoundingClientRect();
      const action = element.querySelector(".otk-connection-reload")!
        .getBoundingClientRect();
      return Math.abs(text.y + text.height / 2 - action.y - action.height / 2);
    });
    expect(centers).toBeLessThan(1);
    const screenshot = info.outputPath(`${theme}-updated.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    await info.attach("updated-state", {
      path: screenshot,
      contentType: "image/png",
    });
    await expect(
      card.locator(".otk-server-check-screen, .otk-server-check-count"),
    ).toHaveCount(0);
    noReloadLoop();
    await reload.click();
    await expectPrompt(
      prompt,
      "This draft must survive the deployment and Reload",
    );
    await expect(page.locator('[data-connection-state="connected"]').first())
      .toBeVisible();
  });
}

test("transport.reload restores the unsaved prompt editor buffer", {
  tag: ["@transport", "@isolated", "@composer"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Editor custody",
  });
  await openSession(state, page, session.id);
  await promptBox(page).fill("Original prompt");
  await page.getByRole("button", { name: "Edit prompt", exact: true }).click();
  const editor = page.getByRole("dialog").locator("textarea");
  await editor.fill("Unsaved editor bytes, not yet applied to the prompt");
  await page.reload();
  await expect(editor).toHaveValue(
    "Unsaved editor bytes, not yet applied to the prompt",
  );
});

for (const outcome of ["rejected", "preparing"] as const) {
  test(`transport.reload retains ${outcome} send custody`, {
    tag: ["@transport", "@isolated", "@composer", "@messages"],
  }, async ({ isolatedState: state, page }) => {
    const original = "Original send retained through reload";
    if (outcome === "preparing") {
      await state.native("/session", "POST", {
        title: "Attachment recall source for reload custody",
        messages: [{
          parts: [
            { type: "text", text: original },
            {
              type: "file",
              filename: "report.pdf",
              mime: "application/pdf",
              url: `data:application/pdf;base64,${btoa("%PDF-1.4\n%%EOF\n")}`,
            },
          ],
        }],
      });
    }
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Reload custody",
    });
    const frames = await wire(
      page,
      (frame) =>
        outcome === "rejected" && frame.method === "session.outbox.enqueue"
          ? { ...frame, params: { ...frame.params, sessionID: "" } }
          : frame,
    );
    await openSession(state, page, session.id);
    frames.hold((frame, request) =>
      outcome === "preparing"
        // 07a75161: promotion is bookkeeping after Send admission. Hold the
        // real recalled-attachment read instead, while the send is preparing.
        ? request?.method === "history.attachments"
        : frame.t === "content" && frame.sessionID === session.id ||
          frame.t === "load.chunk" &&
            (frame.data as { kind?: string })?.kind === "message-page" ||
          request?.method === "session.messages" ||
          request?.method === "session.outbox.enqueue"
    );
    const prompt = promptBox(page);
    if (outcome === "preparing") {
      await prompt.press("ArrowUp");
      await expectPrompt(prompt, `${original} [PDF 1]`);
      await expect(chips(page)).toHaveCount(1);
    } else await prompt.fill(original);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const pending = page.locator('[data-send-state="pending"]');
    await expect(pending).toBeInViewport();
    const id = await pending.getAttribute("data-message");
    if (outcome === "rejected") {
      await expect.poll(() =>
        frames.held.some(({ request }) =>
          request?.method === "session.outbox.enqueue"
        )
      ).toBe(true);
    } else {
      await expect.poll(() =>
        frames.held.some(({ request }) =>
          request?.method === "history.attachments"
        )
      ).toBe(true);
      expect(
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        ),
      ).toHaveLength(0);
    }
    await prompt.fill("Newer draft stays independent");
    frames.held.splice(0);
    await page.reload();
    const entry = page.locator(`[data-message="${id}"]`);
    await expect(entry).toContainText(original);
    await expectPrompt(prompt, "Newer draft stays independent");
    await expect(page.locator('[data-connection-state="connected"]').first())
      .toBeVisible();
    // D136 (addendum 6, rules 2 and 5): the reload resumes the held Send
    // under its own ID. While the test still holds its result (rejected) or
    // its attachment read (preparing) it stays Sending, as one bubble.
    const enqueued = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        (frame.params as { messageID?: string } | undefined)?.messageID === id
      ).length;
    if (outcome === "rejected") {
      await expect.poll(enqueued).toBe(2);
    } else {
      await expect.poll(() =>
        frames.held.some(({ request }) =>
          request?.method === "history.attachments"
        )
      ).toBe(true);
      // Its reply, once it reaches native.
      await state.queue(["The resumed prompt ran."]);
    }
    await expect(entry).toHaveAttribute("data-send-state", "pending");
    await expect(entry).toHaveCount(1);
    frames.release();
    if (outcome === "rejected") {
      // The server's refusal ends it, in its own words.
      await expect(entry).toHaveAttribute("data-send-state", "failed");
      await expect(entry).toContainText("Not sent: ");
      await expect(entry).not.toContainText("did not reach");
      expect(enqueued()).toBe(2);
    } else {
      // Prepared again, it reaches native once.
      await expect.poll(async () =>
        (await state.native<{ info: { id: string; role: string } }[]>(
          `/session/${session.id}/message`,
        )).filter(({ info }) => info.id === id).length
      ).toBe(1);
      await expect.poll(async () =>
        JSON.stringify(
          await state.native(`/session/${session.id}/message`),
        )
      ).toContain("The resumed prompt ran.");
      expect(enqueued()).toBe(1);
      await expect(entry).not.toHaveAttribute("data-send-state", "failed");
    }
    await expect(entry).toHaveCount(1);
    await expectPrompt(prompt, "Newer draft stays independent");
  });
}

test(
  "transport.updated Reload retains pending-send custody without a second native send",
  {
    tag: ["@transport", "@isolated", "@composer", "@messages"],
  },
  async ({ isolatedState: state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Pending across Reload",
    });
    const frames = await wire(page);
    await openSession(state, page, session.id);
    let reloadMessageID: string | undefined = undefined;
    frames.hold((frame, request) =>
      (frame.t === "content" || frame.t === "session.outbox") &&
        frame.sessionID === session.id ||
      frame.t === "load.chunk" &&
        (frame.data as { kind?: string })?.kind === "message-page" ||
      request?.method === "session.messages" ||
      request?.method === "session.outbox.enqueue" &&
        frame.t === "request.result" ||
      reloadOutboxProbeIndex(frame, request, session.id, reloadMessageID) >= 0
    );
    const text = "Original pending send, preserve its identity and bytes";
    const answer = "One native send survived Reload.";
    await state.queue([answer]);
    const prompt = promptBox(page);
    await prompt.fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const pending = page.locator('[data-send-state="pending"]');
    await expect(pending).toBeInViewport();
    const id = (await pending.getAttribute("data-message"))!;
    const key = await pending.getAttribute("data-send-key");
    await expect.poll(async () =>
      JSON.stringify(
        await state.native<unknown>(`/session/${session.id}/message`),
      )
    ).toContain(answer);
    await expect.poll(() =>
      state.product("session.outbox.status", {
        sessionID: session.id,
        messageID: id,
      })
    ).toMatchObject({ state: { phase: "started" } });
    await prompt.fill("Newer unsent draft must survive too");
    frames.held.splice(0);
    reloadMessageID = id;
    let loads = 0;
    page.on("load", () => loads++);
    const loaded = page.waitForEvent("load");
    frames.fault({
      t: "error",
      code: "protocol",
      reason: "client-outdated",
      protocol: 999,
      build: "next-build",
    });
    await loaded;
    await expectPrompt(prompt, "Newer unsent draft must survive too");
    await expectForwardedPromptHandoff(
      state,
      page,
      frames,
      session.id,
      id,
      text,
      answer,
    );
    await expectPrompt(prompt, "Newer unsent draft must survive too");
    expect(
      new Set(
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        )
          .map(({ frame }) => frame.ref!.key),
      ),
    ).toEqual(new Set([key]));
    expect(loads).toBe(1);
  },
);
