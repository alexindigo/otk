// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import {
  expectPrimaryBlocked,
  send as composerSend,
  stop as composerStop,
} from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { messages, prompt, reply } from "../../pages/composer.ts";
import { readRecordBody } from "../../pages/transcript.ts";
import {
  composerError,
  rejectedComposerInput,
  reloadComposerError,
} from "../../pages/composer-error.ts";

test.use({ profile: "composer-commands" });
test("composer.native-project-mcp-skill-slash-multiline-and-dirty-new", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const frames = await wire(page);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Commands",
  });
  await openSession(state, page, session.id);
  await prompt(page).pressSequentially("/pro");
  await expect(page.locator(".otk-autocomplete")).toContainText("/probe");
  await prompt(page).press("Enter");
  await expectPrompt(prompt(page), "/probe ");
  // Preserve the original single native multiline insertion, rather than
  // introducing per-character Enter/autocomplete handling into this journey.
  await expect(prompt(page)).toBeFocused();
  await page.keyboard.insertText("inline args\ncontinued arguments");
  await expectPrompt(prompt(page), "/probe inline args\ncontinued arguments");
  await state.queue(["Project command received."]);
  await prompt(page).press("Enter");
  await expect(
    page.locator("[data-role=user] .otk-text").filter({
      hasText: "COMMAND-FIXTURE inline args",
    }),
  ).toContainText("continued arguments");
  if (state.controller.info!.version.startsWith("2.")) {
    await expectPrompt(prompt(page), "");
    try {
      // Prompt-ledger plan (D119): the command ran, so it is Started; native
      // names no message for it, and nothing offers to check or resend it.
      await expect(
        page.locator("[data-role=user] .otk-text").filter({
          hasText: "COMMAND-FIXTURE inline args",
        }),
      ).toHaveCount(1);
      await expect(
        page.getByRole("button", { name: "Check send", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.locator(".otk-toast").filter({
          hasText: "did not provide a way to confirm its message",
        }),
      ).toHaveCount(0);
    } finally {
      const requests = frames.sent.map(({ frame }) => frame).filter((frame) =>
        [
          "session.outbox.enqueue",
          "session.prompt",
          "projects.visit",
          "tasks.create",
        ].includes(frame.method ?? "")
      );
      const keys = new Set(requests.map((frame) => frame.ref?.key));
      await info.attach("command-outcome-boundaries", {
        contentType: "application/json",
        body: JSON.stringify({
          requests,
          outcomes: frames.received.filter((frame) => keys.has(frame.ref?.key)),
        }),
      });
    }
  } else await expectPrompt(prompt(page), "");
  await reply(state, page, session.id, "Project command received.");
  await state.queue(["Skill command received."]);
  await prompt(page).fill("/skills");
  await prompt(page).press("Enter");
  await page.getByRole("combobox", { name: "Search skills" }).fill("canary");
  await page.locator(".otk-skills-picker .otk-picker-option").filter({
    hasText: "canary",
  }).click();
  // Verify the reply while following the live tail. Reading the historical
  // skill record below can move it out of the virtualized viewport.
  await reply(state, page, session.id, "Skill command received.");
  // NT1 keeps injected skill context visible without a user bubble. NT2: a V2
  // skill is a plugin record. Its prose needs the measured viewport after
  // disclosure, not just a mounted header and body shell.
  if (state.controller.info!.version.startsWith("2.")) {
    // D119: the skill ran; no false "could not confirm" notice.
    await expect(
      page.locator(".otk-toast").filter({
        hasText: "did not provide a way to confirm its message",
      }),
    ).toHaveCount(0);
    const skill = '[data-native-record="opencode-v2/skill"]';
    await readRecordBody(page, skill);
    await expect(page.locator(`${skill} .otk-tool-body`)).toContainText(
      "SKILL-FIXTURE content",
    );
  } else {
    await expect(
      page.locator(".otk-messages .otk-text").filter({
        hasText: "SKILL-FIXTURE content",
      }),
    ).toBeVisible();
  }
  const catalog = await state.product("commands.list", {
    sessionID: session.id,
  });
  // V2's command catalog intentionally reports no source provenance.
  const command = catalog.find((command) =>
    command.name.includes("fixture-prompt")
  )!;
  await state.queue(["MCP command received."]);
  await prompt(page).fill(`/${command.name} topic-value`);
  await prompt(page).press("Enter");
  await expect(
    page.locator("[data-role=user] .otk-text").filter({
      hasText: "MCP prompt topic: topic-value",
    }),
  ).toBeVisible();
  await reply(state, page, session.id, "MCP command received.");
  const observed = await state.observe<
    { requests: { messages: unknown }[]; mcpRequests: { method: string }[] }
  >();
  expect(
    observed.requests.some((request) =>
      JSON.stringify(request.messages).includes("MCP prompt topic: topic-value")
    ),
  ).toBe(true);
  expect(
    observed.mcpRequests.some((request) => request.method === "prompts/get"),
  ).toBe(true);
  await prompt(page).fill("/editor");
  await expect(page.locator(".otk-autocomplete")).toContainText("/editor");
  await prompt(page).press("Enter");
  await expect(page.locator("dialog[open]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  const before = (await state.native<{ id: string }[]>("/session")).length;
  await prompt(page).fill("/new unsent text");
  await prompt(page).press("Enter");
  await expect(page).not.toHaveURL(new RegExp(session.id + "$"));
  await expectPrompt(prompt(page), "");
  await openSession(state, page, session.id);
  await expectPrompt(prompt(page), "unsent text");
  expect((await state.native<{ id: string }[]>("/session")).length).toBe(
    before + 1,
  );
  await prompt(page).fill("/new");
  await expect(page.locator(".otk-autocomplete")).toContainText("/new");
  await prompt(page).press("Enter");
  await expect(page).not.toHaveURL(new RegExp(session.id + "$"));
  await expectPrompt(prompt(page), "");
});
for (const origin of ["keyboard", "button"] as const) {
  test(`composer.pending-send-input-command-after-${origin}`, {
    tag: ["@composer", "@isolated", "@transport"],
  }, async ({ isolatedState: state, page }, info) => {
    const target = await state.native<{ id: string }>("/session", "POST", {
      title: `Pending input from ${origin}`,
    });
    const frames = await wire(page);
    await openSession(state, page, target.id);
    const input = prompt(page), send = composerSend(page);
    const first = `First captured ${origin} prompt`;
    const newer = `Newer ${origin} shell draft`;
    const running = await state.queue(
      ["First captured effect finished."],
      "held",
    );
    let release: Promise<unknown> | undefined;
    const releaseReply = () => release ??= state.release(running.gate);
    frames.hold((frame, request) =>
      frame.t === "content" && frame.sessionID === target.id ||
      frame.t === "load.chunk" &&
        (frame.data as { kind?: string })?.kind === "message-page" ||
      frame.t === "request.result" &&
        ["session.outbox.enqueue", "session.messages"].includes(
          request?.method ?? "",
        )
    );
    await input.fill(first);
    await expect(send).toBeEnabled();
    const original = await send.elementHandle();
    try {
      if (origin === "keyboard") await input.press("Enter");
      else await send.click();
      await expect.poll(() =>
        frames.held.some(({ frame, request }) =>
          frame.t === "request.result" &&
          request?.method === "session.outbox.enqueue"
        )
      ).toBe(true);
      // D106: an admitted request with no new draft shows the single Stop face.
      await expect(send).toHaveCount(1);
      await expect(send).toHaveAccessibleName("Stop");
      await expect(composerStop(page)).toBeEnabled();
      await expectPrompt(input, "");
      // Native execution can start before the browser receives the receipt.
      await expect.poll(async () =>
        (await messages(state, target.id)).some(({ info }) =>
          info.role === "assistant"
        )
      ).toBe(true);
      await info.attach("held-send-before-input-command", {
        body: JSON.stringify({ origin, held: frames.held, sent: frames.sent }),
        contentType: "application/json",
      });

      // A trailing space keeps autocomplete out of Enter's path. This must
      // reach the composer activation owner, not a picker shortcut.
      await input.fill("/prompt.shell.enter ");
      await expect(page.locator(".otk-autocomplete")).toHaveCount(0);
      await input.press("Enter");
      await expect(page.locator(".otk-prompt > label")).toHaveText("Shell");
      await expectPrompt(input, "");
      await expect(send).toHaveCount(1);
      await expect(send).toHaveAccessibleName("Stop");
      await expect(composerStop(page)).toBeEnabled();

      await input.fill(newer);
      await expect(send).toHaveAccessibleName("Send");
      await expectPrimaryBlocked(send, "Previous message still sending");
      await input.press("Enter");
      await expectPrompt(input, newer);
      await expect(send).toHaveAccessibleDescription(
        /Previous message still sending$/,
      );
      expect(
        await send.evaluate((node, original) => node === original, original),
      )
        .toBe(true);
      const effects = () =>
        frames.sent.filter(({ frame }) =>
          frame.params?.sessionID === target.id &&
          ["session.outbox.enqueue", "session.shell", "session.command"]
            .includes(
              frame.method ?? "",
            )
        );
      expect(effects()).toHaveLength(1);
      frames.release();
      await releaseReply();
      await expect(send).toBeEnabled();
      await reply(state, page, target.id, "First captured effect finished.");
      await expectPrompt(input, newer);
      await expect(page.locator(".otk-prompt > label")).toHaveText("Shell");
      await expect.poll(async () =>
        (await messages(state, target.id)).filter((row) =>
          row.info.role === "user"
        ).length
      ).toBe(1);
      const users = (await messages(state, target.id)).filter((row) =>
        row.info.role === "user"
      );
      expect(
        users[0].parts.some((part) =>
          part.type === "text" && part.text === first
        ),
      ).toBe(true);
      expect(effects()).toHaveLength(1);
      expect(
        await send.evaluate((node, original) => node === original, original),
      )
        .toBe(true);
      await expect(page.locator(".otk-composer-dock [role=alert]")).toHaveCount(
        0,
      );
    } finally {
      frames.release();
      await releaseReply();
      await original?.dispose();
    }
  });
}

test.describe("long command", () => {
  test.use({ profile: "composer-long-command" });
  // Prompt-ledger plan, addendum 1 decision on 2.x commands: OTK never holds
  // a person's prompt behind a running command. Native's queue orders it.
  // opencode 1.x has no native queue: OTK holds the prompt with its reason.
  test(
    "composer.prompt-during-long-command-reaches-native-queue-at-once",
    { tag: ["@composer", "@isolated", "@duration"] },
    async ({ isolatedState: state, page }) => {
      const isV2 = state.controller.info!.version.startsWith("2.");
      test.setTimeout(120_000);
      const held = await state.controller.call<{ gate: string }>(
        "queueScript",
        {
          lease: state.lease.lease,
          chunks: ["Long slash ", "finished."],
          delay: 16000,
          gate: "held",
        },
      );
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Prompt during a long command",
      });
      await openSession(state, page, session.id);
      await prompt(page).fill("/probe still running");
      await prompt(page).press("Enter");
      await expect(page.locator("[data-role=user] .otk-text")).toContainText(
        "LONG-COMMAND still running",
      );
      await expect(composerSend(page)).toHaveAccessibleName("Stop");
      const followUp = "Follow up while the command still runs.";
      await state.queue(["The follow-up ran after the command."]);
      await prompt(page).fill(followUp);
      await composerSend(page).click();
      const bubble = page.locator("[data-role=user]").filter({
        hasText: followUp,
      });
      if (isV2) {
        // Handed to native's queue at once, while the command is still held.
        await expect(bubble.getByText(/^Waiting in opencode's queue/))
          .toBeVisible();
        await expect.poll(async () =>
          (await state.native<{ id: string }[]>(
            `/session/${session.id}/inbox`,
          )).length
        ).toBeGreaterThan(0);
      } else {
        // OTK holds it behind the command's reply.
        await expect(bubble.locator(".otk-send-meta")).toHaveText(
          "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
        );
        expect(JSON.stringify(await messages(state, session.id))).not
          .toContain(followUp);
      }
      await expect(page.locator("[data-role=assistant] .otk-text"))
        .toHaveCount(0);
      await state.release(held.gate);
      // The scripted command reply finishes after its own delay.
      await expect(
        page.locator("[data-role=assistant] .otk-text").filter({
          hasText: "Long slash finished.",
        }),
      ).toBeVisible({ timeout: 60_000 });
      await reply(
        state,
        page,
        session.id,
        "The follow-up ran after the command.",
      );
      const texts = await page.locator("[data-role=assistant] .otk-text")
        .allTextContents();
      expect(texts).toEqual([
        "Long slash finished.",
        "The follow-up ran after the command.",
      ]);
    },
  );
  test(
    "composer.long-slash-keeps-one-bubble-and-newer-draft-until-real-completion",
    { tag: ["@composer", "@isolated", "@duration"] },
    async ({ isolatedState: state, page }) => {
      test.setTimeout(120_000);
      const held = await state.controller.call<{ gate: string }>(
        "queueScript",
        {
          lease: state.lease.lease,
          chunks: ["Long slash ", "finished."],
          delay: 16000,
          gate: "held",
        },
      );
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Long slash",
      });
      await openSession(state, page, session.id);
      await prompt(page).fill("/probe multiline\narguments");
      await prompt(page).press("Enter");
      await expectPrompt(prompt(page), "");
      // Prompt-ledger plan, addendum 1 and D119: the command is one record
      // with one bubble; on opencode 2.x native's message is that bubble.
      await expect(page.locator("[data-role=user] .otk-text")).toHaveCount(1);
      await expect(page.locator("[data-role=user] .otk-text")).toContainText(
        "LONG-COMMAND multiline",
      );
      // D106: the running command keeps one control, with its Stop face.
      await expect(composerSend(page)).toHaveCount(1);
      await expect(composerSend(page)).toHaveAccessibleName("Stop");
      await expect(composerStop(page)).toBeEnabled();
      await prompt(page).fill("keep the next draft");
      await expect(prompt(page)).toBeEditable();
      await expect(page.locator(".otk-composer-dock [role=alert]"))
        .toHaveCount(0);
      // A new draft returns the control to Send; OTK no longer holds the
      // command's request, so nothing blocks the next Send.
      await expect(composerSend(page)).toHaveAccessibleName("Send");
      await state.release(held.gate);
      await expect(page.locator("[data-role=assistant] .otk-text")).toHaveText(
        "Long slash finished.",
        { timeout: 60_000 },
      );
      await expect(
        page.locator(".otk-message[data-role=assistant] .otk-streaming"),
      ).toHaveCount(0);
      await expectPrompt(prompt(page), "keep the next draft");
      await expect(page.locator(".otk-prompt [role=alert]")).toHaveCount(0);
    },
  );
});
test("composer.deferred-slash-failure-keeps-new-draft-and-reloads-authority", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await state.native<{ id: string; nativeID: string }>(
    "/session",
    "POST",
    {
      title: "Slash failure",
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
      "command",
    );
    return;
  }
  const snapshot = await composerError(state, page, frames, session.id);
  expect(snapshot.error).toMatch(/^Command not found: "missing-otk-command"\./);
  await expectPrompt(prompt(page), "keep this draft");
  await reloadComposerError(state, page, frames, session.id, snapshot);
  expect((await state.observe<{ requests: unknown[] }>()).requests)
    .toHaveLength(0);
});
