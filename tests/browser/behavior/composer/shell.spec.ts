// SPDX-License-Identifier: LGPL-3.0-only
import type { Page, TestInfo } from "@playwright/test";
import { expectPrompt, selectionOffsets } from "../../support/prompt.ts";
import {
  send as composerSend,
  stop as composerStop,
} from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import {
  createBrowserWsScript,
  parseWsTestFrame,
} from "../../../support/ws-frame.ts";
import {
  messages,
  pasteText,
  prompt,
  reply,
  waitingLabel,
} from "../../pages/composer.ts";
import { activity } from "../../pages/sessions.ts";
import {
  expandTool,
  openRecord,
  readRecordBody,
  revealTool,
  shellOutput,
  shellRun,
  showSessions,
} from "../../pages/transcript.ts";
import {
  composerError,
  rejectedComposerInput,
  reloadComposerError,
} from "../../pages/composer-error.ts";
import { isReplyBody } from "./shell-reply-frame.ts";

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
  // Prompt-ledger plan, addendum 1: on 2.x the running shell is the ledger's
  // record in flight; opencode 1.x runs it as a native reply.
  await expect(composerSend(page)).toHaveAccessibleDescription(
    isV2 ? /Running command/ : /Current reply/,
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
  // Prompt-ledger plan, addendum 1: the shell command is a ledger record; OTK
  // no longer holds its request, so nothing blocks the next Send.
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
// Prompt-ledger plan, addendum 1 decision on shells: native runs a shell
// outside a session turn and would not order a prompt after it, so the
// prompt waits in OTK with that reason and goes over when the shell exits.
test(
  "composer.prompt-behind-a-running-shell-waits-and-hands-over-at-exit",
  { tag: ["@composer", "@isolated", "@duration"] },
  ({ isolatedState: state, page }, info) =>
    promptBehindShell(state, page, info),
);

test(
  "composer.prompt-behind-a-running-shell-waits-and-hands-over-at-exit.later-frames-held",
  { tag: ["@composer", "@isolated", "@duration"] },
  ({ isolatedState: state, page }, info) =>
    promptBehindShell(state, page, info, true),
);

async function observeReplyFrames(
  page: Page,
  matchesBody: (frame: Frame) => boolean,
  holdLaterFrames: boolean,
) {
  let resolve!: () => void;
  const received = new Promise<void>((done) => resolve = done);
  function record(payload: string | Buffer) {
    if (matchesBody(parseWsTestFrame<Frame>(payload))) resolve();
  }
  if (holdLaterFrames) {
    // With routeWebSocket, framereceived observes the upstream socket, not
    // delivery past the fence. Observe the routed message in the document.
    await page.exposeFunction(
      "recordRoutedReply",
      (raw: string) => record(raw),
    );
    await page.addInitScript(
      createBrowserWsScript((_listen, decode) => {
        const dispatch = EventTarget.prototype.dispatchEvent;
        EventTarget.prototype.dispatchEvent = function dispatchRoutedMessage(
          event,
        ) {
          const result = dispatch.call(this, event);
          if (
            event.type === "message" && event instanceof MessageEvent &&
            this instanceof WebSocket &&
            new URL(this.url).pathname.endsWith("/ws")
          ) {
            const decoded = decode(event.data);
            if (typeof decoded === "string") {
              void Reflect.get(globalThis, "recordRoutedReply")(decoded);
            } else {
              void decoded.then((raw) =>
                Reflect.get(globalThis, "recordRoutedReply")(raw)
              );
            }
          }
          return result;
        };
      }),
    );
  } else {
    page.on("websocket", function observeSocket(socket) {
      if (!new URL(socket.url()).pathname.endsWith("/ws")) return;
      socket.on("framereceived", ({ payload }) => record(payload));
    });
  }
  return { received };
}

function holdFromReplyBody(
  frames: Awaited<ReturnType<typeof wire>>,
  sessionID: string,
  matchesBody: (frame: Frame) => boolean,
) {
  let laterHeld!: () => void;
  const later = new Promise<void>((resolve) => laterHeld = resolve);
  let holding = false;
  frames.hold(function holdReplyAndLater(frame) {
    if (!holding) return holding = matchesBody(frame);
    if (frame.t === "content" && frame.sessionID === sessionID) laterHeld();
    return true;
  });
  return later;
}

async function promptBehindShell(
  state: TestState,
  page: Page,
  info: TestInfo,
  holdLaterFrames = false,
) {
  // The decision covers opencode 2.x shells. On 1.x the shell is a native
  // reply that the prompt also waits behind.
  const isV2 = state.controller.info!.version.startsWith("2.");
  test.setTimeout(120_000);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Prompt behind a shell",
  });
  const answer = "The prompt ran after the shell.";
  function matchesBody(frame: Frame) {
    return isReplyBody(frame, session.id, answer);
  }
  const receipt = await observeReplyFrames(page, matchesBody, holdLaterFrames);
  const frames = holdLaterFrames ? await wire(page) : undefined;
  await openSession(state, page, session.id);
  await prompt(page).press("!");
  await prompt(page).pressSequentially("sleep 8; echo shell-finished-first");
  await prompt(page).press("Enter");
  if (!isV2) await revealTool(page, shellRun(state, "running"));
  await expect(page.locator(shellRun(state, "running"))).toBeVisible();
  const text = "Run this after the shell command.";
  // opencode 2.x first answers the shell's output on its own step, then the
  // prompt (observed with no hold involved).
  if (isV2) await state.queue(["The shell output was read."]);
  await state.queue([answer]);
  await prompt(page).fill(text);
  const bubble = page.locator("[data-role=user]").filter({ hasText: text });
  const laterHeld = frames &&
    holdFromReplyBody(frames, session.id, matchesBody);
  try {
    await composerSend(page).click();
    await expect(bubble.locator(".otk-send-meta")).toHaveText(
      isV2
        ? "Waiting for the shell command to finish"
        : "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
    );
    expect(JSON.stringify(await messages(state, session.id))).not.toContain(
      text,
    );
    // Nothing reaches native's inbox while the shell runs.
    if (isV2) {
      expect(await state.native(`/session/${session.id}/inbox`)).toEqual([]);
    }
    await expect(page.locator(shellRun(state, "running"))).toHaveCount(1);
    // Revealing the 1.x tool opened Work; the session row lives in Sessions.
    if (!isV2) await showSessions(page);

    if (frames) {
      // Require a real later transcript frame so the fence cannot pass vacuously.
      await laterHeld;
      const output = page.locator("[data-role=assistant] .otk-text").filter({
        hasText: answer,
      });
      expect(await output.count()).toBe(0);
      const body = frames.held.shift()!;
      expect(matchesBody(body.frame)).toBe(true);
      expect(frames.held.length).toBeGreaterThan(0);
      body.deliver();
      await receipt.received;
      await expect(output).toHaveText(answer);
    } else {
      await receipt.received;
    }
  } finally {
    frames?.release();
  }
  await reply(state, page, session.id, answer);
  await expect(bubble.getByText(waitingLabel)).toHaveCount(0);
  const rows = JSON.stringify(await messages(state, session.id));
  expect(rows.indexOf("shell-finished-first")).toBeLessThan(
    rows.indexOf(text),
  );
  // Handed over once: one model request carries the prompt.
  const requests =
    (await state.observe<{ requests: { messages: unknown }[] }>()).requests;
  await info.attach("provider-requests", {
    contentType: "application/json",
    body: JSON.stringify(requests),
  });
  expect(
    requests.filter((request) =>
      JSON.stringify(request.messages).includes(text)
    ),
  ).toHaveLength(1);
}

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
      const snapshot = await composerError(state, page, frames, session.id);
      expect(snapshot.error).toMatch(/^Agent not found: "missing-otk-agent"\./);
      await expectPrompt(prompt(page), "keep this draft");
      await reloadComposerError(state, page, frames, session.id, snapshot);
      expect((await state.observe<{ requests: unknown[] }>()).requests)
        .toHaveLength(0);
    },
  );
});
