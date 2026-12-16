// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { send, stop } from "../../pages/primary-action.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { isolatedTest } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { messages, prompt, reply, sendPrompt } from "../../pages/composer.ts";
import { newSessionInTask, seedSessionTask } from "../../pages/crumbs.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import {
  lastProviderUserContent,
  nativeAssistantReplies,
  type ProviderRequest,
} from "../../support/keymap-observation.ts";
const palette = "dialog[aria-label=Commands][open]";
const keys = 'dialog[aria-label="Keyboard shortcuts"][open]';
const enteredPlanReply = "Plan mode reminder acknowledged.";
const leftPlanReply = "Plan mode exit reminder acknowledged.";

async function expectKeymapRequests(state: TestState, expected: unknown[]) {
  const { requests, pending, unexpected } = await state.observe<{
    requests: ProviderRequest[];
    pending: number;
    unexpected: number;
  }>();
  expect(requests.map(lastProviderUserContent)).toEqual(expected);
  expect({ pending, unexpected }).toEqual({ pending: 0, unexpected: 0 });
}

test("menus.palette-project-and-slash-share-native-create-command", {
  tag: ["@menus"],
}, async ({ state, page }) => {
  const seed = await state.native<{ id: string }>("/session", "POST", {
    title: "Command invokers",
  });
  await seedSessionTask(state, seed.id, "Command invokers task");
  const frames = await wire(page);
  await openSession(state, page, seed.id);
  // Style7 moved shipped navigation into ProjectInbox; its action name is stable.
  // notes/2026-11-21-style7fix.md, component ownership; decision 54.
  await page.getByRole("button", { name: "Search commands", exact: true })
    .click();
  await expect(page.locator(palette)).toBeVisible();
  await page.locator("input[name=command-search]").fill("New session");
  await page.locator('[data-command="session.new"]').click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  await expect(page.locator(palette)).toHaveCount(0);
  await expect(prompt(page)).toBeVisible();
  await state.queue(["ok"]);
  await prompt(page).fill("Materialize from palette");
  await prompt(page).press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  const first = page.url();
  await newSessionInTask(page).click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  await state.queue(["ok"]);
  await prompt(page).fill("Materialize from +");
  await prompt(page).press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  await expect(page).not.toHaveURL(first);
  const second = page.url();
  await prompt(page).fill("/new");
  await expect(page.locator(".otk-autocomplete")).toContainText("/new");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  await expectPrompt(prompt(page), "");
  await state.queue(["ok"]);
  await prompt(page).fill("Materialize from /new");
  await prompt(page).press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  await expect(page).not.toHaveURL(second);
  expect(
    (await state.native<{ directory: string }[]>("/session")).filter((row) =>
      row.directory === state.directory
    ),
  ).toHaveLength(4);
  expect(
    frames.sent.filter(({ frame }) => frame.method === "tasks.createSession"),
  )
    .toHaveLength(3);
});

test("menus.escape-layer-priority-then-double-escape-native-interrupt", {
  tag: ["@menus"],
}, async ({ state, page }) => {
  const seed = await state.native<{ id: string }>("/session", "POST", {
    title: "Escape layers",
  });
  const frames = await wire(page);
  await openSession(state, page, seed.id);
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    chunks: [],
    tool: {
      name: "bash",
      input: { command: "echo layers", description: "layer proof" },
    },
  });
  await state.queue(["After permission."]);
  await prompt(page).pressSequentially("Run the layer probe");
  await sendPrompt(page);
  await page.locator(".otk-permission-actions button").nth(1).click();
  await expect(page.locator(".otk-permission-confirm")).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.locator(palette)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(palette)).toHaveCount(0);
  await expect(page.locator(".otk-permission-confirm")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".otk-permission-confirm")).toHaveCount(0);
  await expect(page.locator(".otk-permission-dock")).toBeVisible();
  expect(frames.sent.filter(({ frame }) => frame.method === "session.abort"))
    .toHaveLength(0);
  await page.locator(".otk-permission-actions button").first().click();
  await reply(state, page, seed.id, "After permission.");
  const held = await state.queue(["stream\n"], "held");
  await prompt(page).fill("Interrupt this long turn");
  await sendPrompt(page);
  await expect(page.locator(`[data-session="${seed.id}"]`)).toHaveAttribute(
    "data-status",
    "busy",
  );
  await expect(
    page.locator("[data-role=assistant] .otk-text").filter({
      hasText: "stream ",
    }),
  ).toContainText("stream");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-interrupt-confirmation]"))
    .toHaveAccessibleDescription(
      /Esc again to interrupt/,
    );
  // The empty running composer presents Stop; Escape uses the same owner.
  await expect(send(page)).toHaveAccessibleName("Stop");
  await expect(stop(page)).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.locator(`[data-session="${seed.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await expect(
    page.locator(".otk-message-footer").filter({ hasText: "interrupted" }),
  ).toBeVisible();
  expect(frames.sent.filter(({ frame }) => frame.method === "session.abort"))
    .toHaveLength(1);
  await state.release(held.gate);
});

test("menus.rebind-conflict-save-native-key-reload-and-reset", {
  tag: ["@menus"],
}, async ({ state, page }) => {
  const seed = await state.native<{ id: string }>("/session", "POST", {
    title: "Rebind proof",
  });
  const frames = await wire(page);
  await openSession(state, page, seed.id);
  await page.locator(".otk-keys-entry").click();
  await expect(page.locator(keys)).toBeVisible();
  await expect(page.locator('[data-binding="prompt.newline"] > span'))
    .toContainText("Insert newline");
  await expect(page.locator('[data-binding="prompt.submit"] > span'))
    .toContainText("Send prompt");
  await page.locator('[data-binding="palette.open"] button').first().click();
  await page.locator('[data-binding="palette.open"] input').click();
  await page.keyboard.press("Shift+?");
  await expect(page.locator(".otk-dialog [role=alert]")).toContainText(
    "Conflicts with help.keys",
  );
  expect(frames.sent.filter(({ frame }) => frame.method === "prefs.set"))
    .toHaveLength(0);
  await page.keyboard.press("Control+j");
  await expect(page.locator('[data-binding="palette.open"] kbd')).toHaveText(
    "Ctrl+J",
  );
  await expect(page.locator('[data-binding="palette.open"] input')).toHaveCount(
    0,
  );
  expect((await state.product("prefs.get", {})).keymap).toEqual({
    "palette.open": "Ctrl+j",
  });
  await page.keyboard.press("Escape");
  await prompt(page).click();
  await page.keyboard.press("Control+j");
  await expect(page.locator(palette)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(prompt(page)).toBeVisible();
  await page.locator(".otk-keys-entry").click();
  await expect(page.locator('[data-binding="palette.open"] kbd')).toHaveText(
    "Ctrl+J",
  );
  await page.keyboard.press("Escape");
  await prompt(page).click();
  await page.keyboard.press("Control+j");
  await expect(page.locator(palette)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator(".otk-keys-entry").click();
  await page.locator('[data-binding="palette.open"] button').last().click();
  await expect(page.locator('[data-binding="palette.open"] kbd')).toHaveText(
    "Ctrl+K",
  );
  await expect.poll(async () => (await state.product("prefs.get", {})).keymap)
    .toEqual({});
  await page.keyboard.press("Escape");
  await prompt(page).click();
  await page.keyboard.press("Control+k");
  await expect(page.locator(palette)).toBeVisible();
  await page.keyboard.press("Escape");
});

test("settings.composer-tab-modes-and-agent-picker", {
  tag: ["@menus", "@composer"],
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Composer Tab setting",
  });
  await openSession(state, page, session.id);
  const text = prompt(page);
  const agent = (name: string) =>
    page.getByRole("button", { name: new RegExp(`^Agent: ${name}\\b`) });
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const choice = (name: string) =>
    settings.getByRole("button", {
      name: `Tab in the text box: ${name}`,
      exact: true,
    });
  const open = () => page.locator(".otk-settings-entry").click();
  const close = () =>
    settings.getByRole("button", { name: "Close settings" }).click();
  await expect(agent("Build")).toBeVisible();
  await text.click();
  await page.keyboard.press("Tab");
  await expect(agent("Plan")).toBeVisible();
  await expect(text).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(agent("Build")).toBeVisible();
  await expect(text).toBeFocused();

  await open();
  const switching = choice("Switch agent");
  await expect(switching).toHaveAccessibleDescription(/agent picker/);
  await switching.click();
  await page.getByRole("option", { name: "Move focus", exact: true }).click();
  await expect(choice("Move focus")).toBeVisible();
  await close();
  await page.reload();
  await expect(agent("Build")).toBeVisible();
  await open();
  await expect(choice("Move focus")).toBeVisible();
  await close();

  await expect(agent("Build")).toBeVisible();
  await text.click();
  await page.keyboard.press("Tab");
  await expect(text).not.toBeFocused();
  await expect(agent("Build")).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await expect(text).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(text).not.toBeFocused();
  await expect(agent("Build")).toBeVisible();
  await agent("Build").click();
  await page.getByRole("option", { name: /^Plan\b/ }).click();
  await expect(agent("Plan")).toBeVisible();
});

test("menus.essential-agent-forward-reverse-newline-and-native-selection", {
  tag: ["@menus"],
}, async ({ state, page }) => {
  const seed = await state.native<{ id: string }>("/session", "POST", {
    title: "Agent keys",
  });
  const frames = await wire(page);
  await openSession(state, page, seed.id);
  await expect(page.locator(".otk-composer-agent:not([inert] *)")).toHaveText(
    "Build",
  );
  await prompt(page).click();
  for (
    const [key, agent] of [["Tab", "Plan"], ["Shift+Tab", "Build"], [
      "Tab",
      "Plan",
    ]]
  ) {
    await page.keyboard.press(key);
    await expect(page.locator(".otk-composer-agent:not([inert] *)")).toHaveText(
      agent,
    );
  }
  const v2 = state.controller.info!.version.startsWith("2.");
  const selectedPrompt = "Use the selected agent";
  const selectedReply = "Selected plan replied.";
  // V2 sends the separate reminder first, when the prompt is submitted.
  if (v2) await state.queue([enteredPlanReply]);
  await state.queue([selectedReply]);
  await prompt(page).pressSequentially(selectedPrompt);
  await page.keyboard.press("Shift+Enter");
  await expectPrompt(prompt(page), `${selectedPrompt}\n`);
  expect((await state.observe<{ requests: unknown[] }>()).requests)
    .toHaveLength(0);
  await sendPrompt(page);
  await reply(state, page, seed.id, selectedReply);
  expect(
    frames.sent.find(({ frame }) => frame.method === "session.outbox.enqueue")!
      .frame.params!.agent,
  ).toBe("plan");
  const native = await messages(state, seed.id);
  if (v2) {
    expect(nativeAssistantReplies(native)).toEqual([
      { text: enteredPlanReply, agent: "plan" },
      { text: selectedReply, agent: "plan" },
    ]);
  } else {
    expect(
      native.some((row) =>
        row.info.role === "user" && row.info.agent === "plan"
      ),
    ).toBe(true);
  }
  await prompt(page).click();
  await page.keyboard.press("Shift+?");
  await expectPrompt(prompt(page), "?");
  await expect(page.locator(keys)).toHaveCount(0);
  if (v2) {
    await expectKeymapRequests(state, [
      expect.stringContaining("You are in Plan mode."),
      `${selectedPrompt}\n`,
    ]);
  }
});

isolatedTest.describe("configured primary order", () => {
  isolatedTest.use({ profile: "menus-default" });
  isolatedTest(
    "menus.configured-default-primary-order-preserves-unselected-send",
    { tag: ["@menus", "@isolated"] },
    async ({ isolatedState: state, page }) => {
      const seed = await state.native<{ id: string }>("/session", "POST", {
        title: "Configured default cycle",
      });
      // Read the native catalog through the same public directory catalog port.
      const catalog = await state.product("agents.list", {
        sessionID: seed.id,
        primary: true,
      });
      expect(catalog.map((agent) => agent.id ?? agent.name)).toEqual([
        "plan",
        "build",
      ]);
      const frames = await wire(page);
      await openSession(state, page, seed.id);
      await expect(page.locator(".otk-composer-agent:not([inert] *)"))
        .toHaveText("Plan");
      const v2 = state.controller.info!.version.startsWith("2.");
      const defaultPrompt = "Keep the backend default";
      const defaultReply = "Default plan replied.";
      if (v2) await state.queue([enteredPlanReply]);
      await state.queue([defaultReply]);
      await prompt(page).fill(defaultPrompt);
      await sendPrompt(page);
      await reply(state, page, seed.id, defaultReply);
      expect(
        frames.sent.find(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        )!.frame.params!.agent,
      ).toBe("plan");
      await prompt(page).click();
      for (
        const [key, agent] of [["Tab", "Build"], ["Shift+Tab", "Plan"], [
          "Shift+Tab",
          "Build",
        ]]
      ) {
        await page.keyboard.press(key);
        await expect(page.locator(".otk-composer-agent:not([inert] *)"))
          .toHaveText(agent);
      }
      const cycledPrompt = "Send the cycled agent";
      const cycledReply = "Cycled build replied.";
      if (v2) await state.queue([leftPlanReply]);
      await state.queue([cycledReply]);
      await prompt(page).pressSequentially(cycledPrompt);
      await sendPrompt(page);
      await reply(state, page, seed.id, cycledReply);
      const native = await messages(state, seed.id);
      if (v2) {
        await expectKeymapRequests(state, [
          expect.stringContaining("You are in Plan mode."),
          defaultPrompt,
          expect.stringContaining("You are NO LONGER in Plan mode."),
          cycledPrompt,
        ]);
        expect(nativeAssistantReplies(native)).toEqual([
          { text: enteredPlanReply, agent: "plan" },
          { text: defaultReply, agent: "plan" },
          { text: leftPlanReply, agent: "build" },
          { text: cycledReply, agent: "build" },
        ]);
      } else {
        const users = native.filter((row) => row.info.role === "user");
        expect(users.map((row) => row.info.agent)).toEqual(["plan", "build"]);
      }
    },
  );
});
