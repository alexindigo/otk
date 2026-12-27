// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expectPrimaryBlocked, send } from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";

test.describe("core capabilities", () => {
  test.use({ profile: "contract-core" });
  test("transport.core-only", {
    tag: ["@transport", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    await page.goto(`${state.url}/#/local/tstv1-core`);
    await expect(page.locator(".otk-messages")).toContainText(
      "Core transcript",
    );
    const input = promptBox(page);
    await input.fill("Keep my draft");
    await expectPrimaryBlocked(
      send(page),
      "Sending is not supported here",
    );
    await input.press("Enter");
    await expect(page.locator(".otk-prompt-announcement")).toHaveText(
      "Sending is not supported here",
    );
    await input.press("Escape");
    await input.press("Escape");
    // D65: Enter consults the same unavailable activation as the button;
    // the refusal preserves the draft and admits no native send.
    await expectPrompt(input, "Keep my draft");
    await input.fill("");
    await input.press("!");
    await expectPrompt(input, "!");
    await expect(page.locator(".otk-prompt label")).toHaveText("Prompt");
    // The accepted index already proves this restored route is unassigned.
    expect(frames.received.find((frame) => frame.t === "index.snapshot"))
      .toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({
          id: "tstv1-core",
          hierarchy: expect.objectContaining({
            ancestry: "complete",
            rootID: "tstv1-core",
            membership: {
              kind: "unassigned",
              rootID: "tstv1-core",
              visibility: "legacy",
            },
          }),
        })]),
      });
    expect(
      frames.sent.filter(({ frame }) => frame.method === "session.messages")
        .map(({ frame }) => frame.params),
    ).toEqual([{ sessionID: "tstv1-core", readOutcome: true, known: [] }]);
    const allowed = [
      "session.get",
      "session.messages",
      "prefs.get",
      "layout.patch",
      "layout.location",
      "frecency.list",
      "projects.visit",
      "sessions.seen",
    ];
    expect(
      frames.sent.flatMap(({ frame }) =>
        frame.t === "request" ? [frame.method] : []
      ).filter((method) => !allowed.includes(String(method))),
    ).toEqual([]);
  });
  test("transport.remove-loading-server", {
    tag: ["@transport", "@contracts", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    // The session's own messages would already make it usable.
    frames.hold((frame, request) =>
      frame.t === "index.snapshot" || frame.t === "index.patch" ||
      (frame.t === "request.result" || frame.t === "load.chunk") &&
        ["session.get", "session.messages"].includes(String(request?.method))
    );
    await page.addInitScript(
      (url) =>
        localStorage.setItem(
          "otk.sidecars",
          JSON.stringify([{
            id: "remote",
            baseUrl: url,
            label: "Loading server",
          }]),
        ),
      state.url,
    );
    await page.goto(`${state.url}/#/remote/tstv1-core`);
    await expect.poll(() => frames.held.length).toBeGreaterThanOrEqual(2);
    await expect.poll(() => frames.connections().opened).toBe(2);
    await expect(send(page)).toHaveCount(
      0,
    );
    await page.locator(".otk-settings-entry").click();
    await page.locator('[data-settings-sidecar="remote"] > header button')
      .click();
    await expect(page.locator('[data-settings-sidecar="remote"]')).toHaveCount(
      0,
    );
    expect(new URL(page.url()).hash).toBe("");
    await expect.poll(() => frames.connections().closed).toBe(1);
    expect(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("otk.sidecars")!).length
      ),
    ).toBe(0);
    frames.release();
    expect(frames.held).toHaveLength(0);
    expect(new URL(page.url()).hash).toBe("");
    // Removing the selected server replaces the route and closes Settings.
    // Its delayed replies cannot reopen either Settings or the removed view.
    await expect(page.locator(".otk-settings,.otk-prompt-input"))
      .toHaveCount(0);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Close settings", exact: true })
      .click();
    await expect(page.locator(".otk-settings,.otk-prompt-input"))
      .toHaveCount(0);
    expect(new URL(page.url()).hash).toBe("");
  });
});

test.describe("reconnecting capabilities", () => {
  test.use({ profile: "contract-reconnect" });
  test("transport.reconnect-dirty-attention", {
    tag: ["@transport", "@contracts", "@isolated", "@attention"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/#/local/tstv1-core`);
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await page.locator("textarea[name=rejection]").fill(
      "Keep permission feedback",
    );
    await page.locator(".otk-question-options [data-question-row]").last()
      .click();
    await page.locator("textarea[name=question-answer]").fill(
      "Keep question answer",
    );
    const question = page.locator(".otk-question-dock");
    await expect(question.getByRole("button", { name: "Send answer" }))
      .toBeInViewport({ ratio: 1 });
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "stop",
    });
    await expect(page.locator(".otk-server-status[data-connection=local]"))
      .toHaveAttribute("aria-label", /: reconnecting;/);
    await expect(page.locator("textarea[name=rejection]")).toHaveValue(
      "Keep permission feedback",
    );
    await expectPrimaryBlocked(
      page.getByRole("button", { name: "Reject request", exact: true }),
      "Reconnect to respond",
    );
    await expect(page.locator("textarea[name=question-answer]")).toHaveValue(
      "Keep question answer",
    );
  });
});

test.describe("initial capabilities", () => {
  test.use({ profile: "contract-initial-question" });
  test("transport.initial-question", {
    tag: ["@transport", "@contracts", "@isolated", "@attention", "@readiness"],
  }, async ({ isolatedState: state, page }) => {
    const frames = await wire(page);
    for (const phase of ["direct", "reload"]) {
      frames.hold(() => true);
      if (phase === "direct") {
        await page.goto(`${state.url}/#/local/tstv1-core`);
      } else await page.reload();
      await expect(page.locator(".otk-app")).toBeVisible();
      await expect.poll(() => frames.held.length).toBeGreaterThan(0);
      // A reload shows the saved session, whose Send waits for the server.
      const dock = page.locator(".otk-permission-dock");
      await expect(phase === "direct" ? send(page).or(dock) : dock)
        .toHaveCount(0);
      frames.release();
      frames.hold((frame, request) =>
        frame.t === "request.result" && request?.method === "question.list"
      );
      await expect.poll(() => frames.held.length).toBeGreaterThan(0);
      await promptBox(page).fill("Keep initial draft");
      await expect(page.locator(".otk-question-dock")).toHaveCount(0);
      frames.release();
      await expect(page.locator(".otk-messages")).toContainText(
        "Core transcript",
      );
      await expect(page.locator(".otk-question-dock")).toBeVisible();
      await expect(promptBox(page)).toBeEditable();
      await expect(send(page))
        .toBeEnabled();
      await expect(
        page.locator(".otk-question-dock [data-primary-action]"),
      ).toBeVisible();
      await expectPrompt(promptBox(page), "Keep initial draft");
      await expect(page).toHaveURL(`${state.url}/#/local/tstv1-core`);
      await page.getByRole("button", { name: "Dismiss", exact: true })
        .click();
      await expect(page.locator(".otk-question-dock")).toHaveCount(0);
      await expect(page.locator(".otk-prompt")).toBeVisible();
      await expect(send(page))
        .toBeEnabled();
      expect((await state.observe<{ calls: number }>()).calls).toBe(
        phase === "direct" ? 1 : 2,
      );
      expect(
        frames.sent.filter(({ frame }) => frame.method === "question.reject")
          .at(-1)!.frame.params?.requestID,
      ).toBe("initial-question");
      await expectPrompt(promptBox(page), "Keep initial draft");
      await expect(page).toHaveURL(`${state.url}/#/local/tstv1-core`);
    }
  });
});

test.describe("pending input without transcript rows", () => {
  test.use({ profile: "contract-empty-question" });
  test("transport.empty-question-occupies-the-transcript-tail", {
    tag: ["@transport", "@attention", "@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    await page.goto(`${state.url}/#/local/tstv1-core`);
    const pane = page.getByRole("region", { name: "Session", exact: true });
    const slot = pane.locator(".otk-composer-slot");
    const composer = slot.locator(".otk-composer");
    const question = pane.getByRole("region", {
      name: "Transcript",
      exact: true,
    })
      .locator(".otk-question-dock");
    const field = promptBox(page).and(composer.locator(".otk-prompt-input"));
    const gaps = () =>
      pane.evaluate((element) => {
        const paneBounds = element.getBoundingClientRect();
        const dock = element.querySelector(".otk-composer-dock")!
          .getBoundingClientRect();
        const transcript = element.querySelector(".otk-transcript-stage")!
          .getBoundingClientRect();
        return {
          above: dock.top - paneBounds.top,
          below: paneBounds.bottom - dock.bottom,
          overlap: transcript.bottom - dock.top,
        };
      });
    await expect(question).toBeVisible();
    await expect(pane.locator(".otk-message-flow")).toHaveAttribute(
      "data-message-count",
      "0",
    );
    await expect(composer).toHaveAttribute("data-takeover", "false");
    await expect(field).toBeEditable();
    const original = await field.elementHandle();
    await expect.poll(async () => Math.abs((await gaps()).below))
      .toBeLessThanOrEqual(1);
    expect((await gaps()).overlap).toBeLessThanOrEqual(.5);
    await question.getByRole("button", { name: "Dismiss", exact: true })
      .click();
    await expect(question).toHaveCount(0);
    await expect(field).toBeVisible();
    await expect(composer).toHaveAttribute("data-takeover", "false");
    expect(
      await field.evaluate((element, before) => element === before, original),
    )
      .toBe(true);
    await expect.poll(async () => (await gaps()).below).toBeGreaterThan(1);
    await expect.poll(async () => {
      const { above, below } = await gaps();
      return Math.abs(above - below);
    }).toBeLessThanOrEqual(1);
  });
});
