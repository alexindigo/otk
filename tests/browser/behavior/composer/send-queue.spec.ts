// SPDX-License-Identifier: LGPL-3.0-only
import { readFile } from "node:fs/promises";
import { expect } from "../../fixtures/evidence.ts";
import { expectPrompt, promptValue } from "../../support/prompt.ts";
import { hasSessionNativeWorkPatch } from "../../../support/inbox-work-patch.ts";
import { assertPromptCustody } from "../../../support/prompt-custody.ts";
import type { ServerFrame } from "@otk/protocol";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import {
  type Frame,
  openSession,
  throughDuration,
  wire,
} from "../../fixtures/wire.ts";
import { tool } from "../../pages/attention.ts";
import {
  messages,
  prompt as input,
  readyChips,
  sendPrompt,
  upload,
} from "../../pages/composer.ts";
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { sessionContext } from "../../pages/sessions.ts";
import {
  text as terminalText,
  viewport as terminalViewport,
} from "../../pages/terminal.ts";
import {
  compactionBoundary,
  prompt,
  settledNativeReply,
} from "../../pages/transcript.ts";

/** Prompt ledger: no bare "Queued"; a waiting prompt names its reason. */
const waitingLabel = new RegExp(
  "^(Waiting in opencode's queue|Sends when the current reply finishes|" +
    "Waiting for a turn boundary to switch model or agent|" +
    "Waiting for this session's current operation to finish|" +
    "Waiting for opencode to reconnect|Waiting for an earlier prompt)",
);

test.use({ profile: "revert-native" });

const tags = { tag: ["@composer", "@messages", "@isolated"] };
const turn = "Finish the current job before working on the follow-ups.";
const reply = "The original job finished without interruption.";
const warmupPrompt = "Initialize the scripted provider for the queue fixture.";

async function readyQueueProvider(state: TestState) {
  if (state.controller.info!.version !== "1.19.3") return;
  // V1's first turn also initializes its native model runtime. Join that
  // work in a setup session before testing the held turn's delivery deadline.
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Queue fixture provider readiness",
  });
  const answer = "The queue fixture provider is ready.";
  await state.queue([answer]);
  await state.native(`/session/${id}/message`, "POST", {
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: warmupPrompt }],
  });
  await settledNativeReply(state, id, answer);
}

async function expectParentPromptReceipt(
  frames: Awaited<ReturnType<typeof wire>>,
  id: string,
) {
  await expect.poll(() => {
    const key = frames.sent.find(({ frame }) =>
      frame.method === "session.outbox.enqueue" &&
      frame.params?.sessionID === id
    )?.frame.ref?.key;
    return key &&
      frames.received.find((frame) =>
        frame.t === "request.result" && frame.ref?.key === key
      )?.outcome;
  }, { timeout: 30_000, message: "Browser receipt for the parent prompt" })
    .toMatchObject({ ok: true });
}

async function expectProviderUserInput(state: TestState, text: string) {
  await expect.poll(async () => {
    const { requests } = await state.observe<{ requests: unknown[] }>({
      fields: ["requests"],
    });
    return receivedPrompt(requests, text);
  }, { timeout: 30_000, message: `Native provider received: ${text}` })
    .toBe(true);
}

async function providerRequests(state: TestState, selected = false) {
  const { requests, selectedRequests } = await state.observe<{
    requests: unknown[];
    selectedRequests: unknown[];
  }>();
  return (selected ? selectedRequests : requests).map((request) =>
    JSON.stringify(request)
  ).filter((body) =>
    !body.includes("Generate a title for this conversation:") &&
    !body.includes(warmupPrompt)
  );
}

async function captureStates(
  state: TestState,
  page: Page,
  info: TestInfo,
  label: string,
  recall?: Locator,
) {
  if (
    state.controller.info!.version !== "2.2.6" && !recall &&
    label !== "rejected"
  ) return;
  for (
    const [theme, name] of [
      ["otk-dark", "dark"],
      ["otk-light", "linen"],
      ["otk-light-stone", "stone"],
    ]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    if (recall) {
      await recall.hover();
      await expect(page.getByRole("tooltip").filter({ hasText: "Recall" }))
        .toBeVisible();
    }
    await page.screenshot({
      path: info.outputPath(`${label}-${name}.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
}

function promptBubble(page: Page, text: string): Locator {
  return page.locator("[data-message][data-role=user]").filter({
    hasText: text,
  });
}

function nativeInbox(state: TestState, id: string) {
  return state.native<{ id: string; type: string; delivery: string }[]>(
    `/session/${id}/inbox`,
  );
}

async function copyFromBubble(page: Page, bubble: Locator, text: string) {
  for (const surface of ["button", "menuitem"] as const) {
    await page.evaluate(() => navigator.clipboard.writeText("before copy"));
    if (surface === "menuitem") {
      await bubble.locator(".otk-user-bubble").click({ button: "right" });
    }
    const scope = surface === "button" ? bubble : page;
    await scope.getByRole(surface, { name: /^Copy(?: prompt)?$/ }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(text);
  }
}

test(
  "composer.ledger-open-prompt-menu-survives-native-admission",
  tags,
  async ({
    isolatedState: state,
    page,
    context,
  }) => {
    await readyQueueProvider(state);
    const v2 = state.controller.info!.version === "2.2.6";
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Menu over native admission",
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const frames = await wire(page);
    await openSession(state, page, id);
    const running = await state.queue([reply], "held");
    const followup = await state.queue(["The follow-up finished."], "held");
    let replying = true;
    try {
      await prompt(page, turn);
      await expectProviderUserInput(state, turn);
      // Native admission evidence arrives while this tab's Send is unanswered.
      frames.hold((frame, request) =>
        frame.t === "content" && frame.sessionID === id ||
        frame.t === "session.outbox" && frame.sessionID === id ||
        frame.t === "request.result" &&
          request?.method === "session.outbox.enqueue"
      );
      const text = "Keep this menu open while opencode admits the prompt.";
      await prompt(page, text);
      const bubble = promptBubble(page, text);
      await expect(bubble.getByText("Sending to OTK", { exact: true }))
        .toBeVisible();
      await page.evaluate(() => navigator.clipboard.writeText("before copy"));
      await bubble.locator(".otk-user-bubble").click({ button: "right" });
      const copy = page.getByRole("menuitem", { name: /^Copy(?: prompt)?$/ });
      await expect(copy).toBeVisible();
      const messageID = await bubble.getAttribute("data-message");
      if (!v2) {
        // Declared limit: opencode 1.x cannot queue, so OTK hands the prompt
        // over (and native admits it) only when the current reply finishes.
        replying = false;
        await state.release(running.gate);
      }
      await expect.poll(() =>
        frames.held.some(({ frame }) =>
          frame.t === "content" &&
          (frame.event as { op: string; message?: { id: string } }).op ===
            "message.upsert" &&
          (frame.event as { message?: { id: string } }).message?.id ===
            messageID
        )
      ).toBe(true);
      // Native content flows from here; this tab's Send stays unanswered.
      const ledgerOnly: Parameters<typeof frames.hold>[0] = (frame, request) =>
        frame.t === "session.outbox" && frame.sessionID === id ||
        frame.t === "request.result" &&
          request?.method === "session.outbox.enqueue";
      frames.hold(ledgerOnly);
      for (const delivery of frames.held.splice(0)) {
        if (ledgerOnly(delivery.frame, delivery.request)) {
          frames.held.push(delivery);
        } else delivery.deliver();
      }
      await expect(bubble).toHaveAttribute("data-send-state", "committed");
      // The same prompt keeps its bubble, so the open menu stays usable.
      await copy.click();
      await expect.poll(() =>
        page.evaluate(() => navigator.clipboard.readText())
      )
        .toBe(text);
    } finally {
      frames.release();
      if (replying) await state.release(running.gate);
      await state.release(followup.gate);
    }
  },
);

test("composer.ledger-copy-while-sending-waiting-and-running", tags, async ({
  isolatedState: state,
  page,
  context,
}) => {
  await readyQueueProvider(state);
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Copy exact prompt text",
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const frames = await wire(page);
  await openSession(state, page, id);
  const running = await state.queue([reply], "held");
  const text = "Copy the *literal* prompt source.";
  const bubble = promptBubble(page, text);
  const answer = "This copied follow-up is still running.";
  const followup = await state.queue([answer], "held");
  try {
    await prompt(page, turn);
    await expectParentPromptReceipt(frames, id);
    await expectProviderUserInput(state, turn);
    frames.hold((frame, request) =>
      frame.t === "session.outbox" && frame.sessionID === id ||
      frame.t === "request.result" &&
        request?.method === "session.outbox.enqueue"
    );
    await prompt(page, text);
    // 2.254: Copy works while the prompt is still being sent.
    await copyFromBubble(page, bubble, text);
    await expect(bubble.getByText("Sending to OTK", { exact: true }))
      .toBeVisible();
    frames.release();
    await expect(
      bubble.getByText(
        /Waiting in opencode's queue|Sends when the current reply finishes/i,
      ),
    )
      .toBeVisible();
    await copyFromBubble(page, bubble, text);
    await state.release(running.gate);
    await expectProviderUserInput(state, text);
    await copyFromBubble(page, bubble, text);
    await state.release(followup.gate);
    await settledNativeReply(state, id, answer);
    await copyFromBubble(page, bubble, text);
  } finally {
    frames.release();
  }
});

test(
  "composer.ledger-admits-human-fifo-during-helper-and-terminal-work",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    await readyQueueProvider(state);
    const v2 = state.controller.info!.version === "2.2.6";
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Human prompt admission under load",
    });
    const { id: child } = await state.native<{ id: string }>(
      "/session",
      "POST",
      {
        title: "Independent running helper",
        parentID: id,
      },
    );
    const frames = await wire(page);
    await openSession(state, page, id);
    await page.getByRole("button", { name: "Open terminal", exact: true })
      .click();
    await expect(terminalViewport(page)).toBeVisible();
    // The shell must have drawn its prompt before it can take input.
    await expect.poll(() => terminalText(page)).not.toBe("Terminal output");
    await terminalViewport(page).click({ position: { x: 8, y: 8 } });
    await page.keyboard.type("sleep 600");
    await page.keyboard.press("Enter");
    const terminalWorking = async () =>
      (await state.product("terminal.list", { sessionID: id })).some((row) =>
        row.status === "running" && row.foreground === "sleep"
      );
    await expect.poll(terminalWorking).toBe(true);
    await page.locator(".otk-composer").getByRole("button", {
      name: "Hide terminal",
      exact: true,
    }).click();

    const running = await state.queue([reply], "held");
    await prompt(page, turn);
    await expectParentPromptReceipt(frames, id);
    await expectProviderUserInput(state, turn);
    const helperText = "This helper stays active through both human turns.";
    await state.queue(["Held helper reply."], "held");
    await state.native(`/session/${child}/prompt_async`, "POST", {
      model: { providerID: "fake", modelID: "scripted" },
      parts: [{ type: "text", text: helperText }],
    });
    await expectProviderUserInput(state, helperText);

    const notice = (text: string) =>
      state.native(`/session/${id}/synthetic`, "POST", { text });
    const noticeA =
      "Synthetic completion arriving before the first human send.";
    const noticeB = "Synthetic completion arriving between human sends.";
    const A = "Human FIFO input A", B = "Human FIFO input B";
    async function intentID(text: string): Promise<string> {
      const sent = () =>
        frames.sent.find(({ frame }) =>
          frame.method === "session.outbox.enqueue" &&
          frame.params?.sessionID === id &&
          JSON.stringify(frame.params.parts).includes(text)
        )?.frame.params?.messageID;
      await expect.poll(sent, { message: `OTK received intent ${text}` })
        .toEqual(expect.any(String));
      return String(sent());
    }
    if (v2) await notice(noticeA);
    await prompt(page, A);
    const aID = await intentID(A);
    if (v2) await notice(noticeB);
    await prompt(page, B);
    const bID = await intentID(B);
    const ids = [aID, bID];
    if (v2) {
      await expect.poll(async () =>
        (await nativeInbox(state, id))
          .filter((row) => row.type === "user")
          .map(({ id, delivery }) => [id, delivery])
      )
        .toEqual([[aID, "queue"], [bID, "queue"]]);
      await expect(
        promptBubble(page, A).getByText(
          /Waiting in opencode's queue.*notification/i,
        ),
      )
        .toBeVisible();
    } else {
      await expect(
        promptBubble(page, A).getByText(
          /Sends when the current reply finishes/i,
        ),
      )
        .toBeVisible();
      expect(
        (await messages(state, id)).filter(({ info }) => ids.includes(info.id)),
      )
        .toHaveLength(0);
    }
    for (const text of [A, B]) {
      await expect(
        promptBubble(page, text).getByText("Queued", { exact: true }),
      )
        .toHaveCount(0);
    }
    expect(await terminalWorking()).toBe(true);
    if (v2) await state.queue(["Native notifications finished their turn."]);
    const first = await state.queue(["Human A finished."], "held");
    await state.queue(["Human B finished."]);
    await state.release(running.gate);
    await expectProviderUserInput(state, A);
    expect((await providerRequests(state)).some((body) => body.includes(B)))
      .toBe(false);
    expect(await terminalWorking()).toBe(true);
    await state.release(first.gate);
    await settledNativeReply(state, id, "Human B finished.");
    expect(
      (await messages(state, id)).filter(({ info }) => ids.includes(info.id))
        .map(({ info }) => info.id),
    ).toEqual(ids);
    expect(
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        ids.includes(String(frame.params?.messageID))
      ).map(({ frame }) => frame.params?.messageID),
    )
      .toEqual(ids);
    expect(await terminalWorking()).toBe(true);
  },
);

test(
  "composer.ledger-recall-native-pending-and-declare-v1-cutoff",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    await readyQueueProvider(state);
    const v2 = state.controller.info!.version === "2.2.6";
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Recall until native start",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const held = await state.queue([reply], "held");
    await prompt(page, turn);
    await expectParentPromptReceipt(frames, id);
    await expectProviderUserInput(state, turn);
    const text = "Recall this exact prompt without stopping the reply.";
    await prompt(page, text);
    const bubble = promptBubble(page, text);
    const messageID = await bubble.getAttribute("data-message");
    if (v2) {
      await expect.poll(async () =>
        (await nativeInbox(state, id)).some((row) =>
          row.id === messageID && row.type === "user" &&
          row.delivery === "queue"
        )
      ).toBe(true);
    } else {
      // V1's declared limit: Recall works only until OTK hands the prompt over.
      await expect(bubble.getByText(/Recall works until then/i)).toBeVisible();
    }
    await bubble.getByRole("button", { name: "Recall", exact: true }).click();
    await expectPrompt(input(page), text);
    await expect(bubble).toHaveCount(0);
    if (v2) {
      expect(
        (await nativeInbox(state, id)).some((row) => row.id === messageID),
      ).toBe(false);
    }
    await expect(page.locator(`[data-session="${id}"]`)).toHaveAttribute(
      "data-status",
      "busy",
    );
    await state.release(held.gate);
    await settledNativeReply(state, id, reply);
    expect((await providerRequests(state)).some((body) => body.includes(text)))
      .toBe(false);
  },
);

for (const surface of ["bubble", "menu"] as const) {
  test(
    `composer.recall-queued-prompt-${surface}`,
    tags,
    async ({ isolatedState: state, page }, info) => {
      await readyQueueProvider(state);
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: "Recall a follow-up",
      });
      const frames = await wire(page);
      await openSession(state, page, id);
      const held = await state.queue([reply], "held");
      const status = page.locator(`[data-session="${id}"]`);
      const text = "Review the deployment checklist next.";
      const bubble = page.locator("[data-message][data-role=user]").filter({
        hasText: text,
      });
      try {
        if (surface === "bubble") {
          // Hold the parent transcript, including catch-up reads, but leave its
          // Send receipt, provider work and busy index publication live.
          frames.hold((frame, request) =>
            frame.t === "content" && frame.sessionID === id ||
            frame.t === "load.chunk" &&
              (frame.data as { kind?: string })?.kind === "message-page" ||
            frame.t === "request.result" &&
              ["session.messages", "messages.list", "history.messages"]
                .includes(request?.method ?? "")
          );
        }
        await prompt(page, turn);
        await expectParentPromptReceipt(frames, id);
        await expectProviderUserInput(state, turn);
        await expect(status).toHaveAttribute("data-status", "busy");

        const first = "Keep this earlier queued follow-up.";
        if (surface === "menu") {
          await state.queue(["The earlier follow-up ran once."]);
          await prompt(page, first);
          await expect(
            page.locator("[data-role=user]").filter({ hasText: first })
              .getByText(waitingLabel),
          ).toBeVisible();
        }
        let attachment: string | null = null;
        if (surface === "menu") {
          const bytes = await page.evaluate(() => {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 16;
            return canvas.toDataURL("image/png").split(",")[1];
          });
          await upload(page, [{
            name: "checklist.png",
            mime: "image/png",
            bytes,
          }]);
          await expect(readyChips(page)).toHaveCount(1);
          attachment = await readyChips(page).locator("img").getAttribute(
            "src",
          );
        }
        if (surface === "bubble") {
          const parentID = frames.sent.find(({ frame }) =>
            frame.method === "session.outbox.enqueue" &&
            frame.params?.sessionID === id
          )?.frame.params?.messageID;
          if (typeof parentID !== "string") {
            throw new Error("Missing parent prompt identity");
          }
          const parentInCustody = () =>
            page.evaluate((id) => {
              // D117: inspect the write-through records, not the old drafts.sends
              // list, without asking the page to checkpoint first.
              return [
                ...Object.entries(sessionStorage),
                ...Object.entries(localStorage),
              ]
                .some(([key, value]) =>
                  key.startsWith("otk.reload.v1:") &&
                  value.includes(JSON.stringify(["value", id]))
                );
            }, parentID);
          await input(page).fill(text);
          const time = new Date();
          await page.clock.install({ time });
          await page.clock.pauseAt(time.getTime() + 1000);
          try {
            await sendPrompt(page);
            await page.clock.runFor(100);
            // Packet 1 / 2.222: the durable receipt already retired browser
            // custody, even while the parent transcript is held.
            expect(await parentInCustody()).toBe(false);
            // Release native start while the 250 ms Enter guard is pending.
            frames.release();
            await expect.poll(parentInCustody, {
              timeout: 30_000,
              message: "Draft custody retired for the exact parent start",
            }).toBe(false);
            await page.clock.runFor(149);
            await expectPrompt(input(page), text);
            expect(await bubble.count()).toBe(0);
            await page.clock.runFor(1);
          } finally {
            await page.clock.resume();
          }
        } else await prompt(page, text);
        await expect(bubble.getByText(waitingLabel)).toBeVisible();
        await expect(bubble).toHaveCount(1);
        expect(
          frames.sent.filter(({ frame }) =>
            frame.method === "session.outbox.enqueue"
          ),
        )
          .toHaveLength(surface === "menu" ? 3 : 2);
        await expectPrompt(input(page), "");
        if (surface === "menu") {
          await input(page).fill("Also check the rollback instructions.");
          await bubble.locator(".otk-user-bubble").click({ button: "right" });
          await page.getByRole("menuitem", { name: "Recall", exact: true })
            .click();
        } else {
          const recall = bubble.getByRole("button", {
            name: "Recall",
            exact: true,
          });
          await expect(recall).toBeVisible();
          const footer = bubble.locator(".otk-message-footer");
          const geometry = await footer.evaluate((element) => {
            const time = element.querySelector("time")!.getBoundingClientRect();
            const recall = element.querySelector("button[aria-label=Recall]")!
              .getBoundingClientRect();
            const label = Array.from(element.querySelectorAll("span")).find((
              node,
            ) =>
              /^Waiting in opencode's queue|^Sends when/.test(
                node.textContent ?? "",
              )
            )!.getBoundingClientRect();
            return {
              alignment: Math.abs(
                (recall.y + recall.height / 2) - (time.y + time.height / 2),
              ),
              labelReadable: label.width >= 30,
              adjacent: label.right <= recall.left,
            };
          });
          expect(geometry.alignment).toBeLessThanOrEqual(1);
          expect(geometry.labelReadable).toBe(true);
          expect(geometry.adjacent).toBe(true);
          await captureStates(state, page, info, "queued-recall", recall);
          await recall.click();
        }
        await expectPrompt(
          input(page),
          surface === "menu"
            ? `Also check the rollback instructions.\n\n${text}` // D116/addendum 5: append to the open draft.
            : text,
        );
        if (surface === "menu") {
          await expect(readyChips(page)).toHaveCount(1);
          await expect(readyChips(page).locator("img")).toHaveAttribute(
            "src",
            attachment!,
          );
        }
        await expect(bubble).toHaveCount(0);
        await expect(status).toHaveAttribute("data-status", "busy");
        expect(
          frames.sent.some(({ frame }) => frame.method === "session.abort"),
        ).toBe(false);
        expect(
          frames.sent.some(({ frame }) => frame.method === "session.withdraw"),
        )
          .toBe(false);
      } finally {
        frames.release();
        await state.release(held.gate);
      }
      await settledNativeReply(state, id, reply);
      if (surface === "menu") {
        await settledNativeReply(state, id, "The earlier follow-up ran once.");
      }
      await expect(status).toHaveAttribute("data-status", "idle");
      expect(
        (await messages(state, id)).filter(({ info }) => info.role === "user"),
      ).toHaveLength(surface === "menu" ? 2 : 1);
      expect(
        (await providerRequests(state)).some((body) => body.includes(text)),
      ).toBe(false);
    },
  );
}

for (const busy of ["compaction", "turn"] as const) {
  test(
    `composer.send-queue-during-${busy}`,
    tags,
    async ({ isolatedState: state, page }, info) => {
      if (busy === "turn") await readyQueueProvider(state);
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: `Follow-ups during ${busy}`,
        ...(busy === "compaction"
          ? {
            messages: [{
              parts: [{ type: "text", text: "Context for the summary" }],
            }],
          }
          : {}),
      });
      await openSession(state, page, id);
      const first = await state.queue([
        busy === "compaction"
          ? "## Objective\n\nA native compaction summary."
          : reply,
      ], "held");
      if (busy === "compaction") {
        const boundary = compactionBoundary(state);
        await sessionContext(page, `[data-session="${id}"]`, "session.compact");
        await page.keyboard.press("Escape");
        await expect(page.locator(boundary.title)).toHaveText(boundary.running);
      } else await prompt(page, turn);
      await expect.poll(async () => (await providerRequests(state)).length)
        .toBeGreaterThan(0);

      await input(page).fill("Inspect send affordance");
      await expect(page.getByRole("button", { name: "Steer", exact: true }))
        .toHaveCount(0);
      const send = page.getByRole("button", { name: "Send", exact: true });
      await expect(send).toHaveAccessibleDescription(
        /Send - queued until the reply finishes/,
      );

      const text = "Follow-up one: check the current build.";
      const next = "Follow-up two: review the release notes.";
      const second = await state.queue(["The build is checked."], "held");
      await state.queue(["The release notes are reviewed."]);
      const bubble = (text: string) =>
        page.locator("[data-message][data-role=user]").filter({
          hasText: text,
        });
      const queued = (text: string) => bubble(text).getByText(waitingLabel);
      await input(page).fill(text);
      await send.click();
      await expect(queued(text)).toBeVisible();
      const id1 = await bubble(text).getAttribute("data-message");
      await prompt(page, next);
      await expect(queued(next)).toBeVisible();
      const id2 = await bubble(next).getAttribute("data-message");
      await throughDuration(10_250, async () => {
        expect(await queued(text).isVisible()).toBe(true);
        expect(await queued(next).isVisible()).toBe(true);
        expect(
          await page.getByText(
            /Checking whether sending prompt finished|Send not confirmed/i,
          ).count(),
        ).toBe(0);
      });
      expect(JSON.stringify(await messages(state, id))).not.toContain(text);
      expect(JSON.stringify(await messages(state, id))).not.toContain(next);
      await state.release(first.gate);
      await expect.poll(async () =>
        (await providerRequests(state)).some((body) => body.includes(text))
      ).toBe(true);
      await expect(queued(text)).toHaveCount(0);
      await expect(queued(next)).toBeVisible();
      await expect(
        bubble(text).getByRole("button", { name: "Recall", exact: true }),
      ).toHaveCount(0);
      if (busy === "turn") await captureStates(state, page, info, "started");
      await state.release(second.gate);
      await settledNativeReply(state, id, "The release notes are reviewed.");
      await expect(queued(next)).toHaveCount(0);
      for (const [content, originalID] of [[text, id1], [next, id2]] as const) {
        await expect(bubble(content)).toHaveCount(1);
        await expect(bubble(content)).toHaveAttribute(
          "data-message",
          originalID!,
        );
        const sent = (await messages(state, id)).filter(({ info, parts }) =>
          info.role === "user" && parts.some((part) => part.text === content)
        );
        expect(sent.map(({ info }) => info.id)).toEqual([originalID]);
      }
    },
  );
}

test(
  "composer.queued-recall-reloads-without-a-second-native-send",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    await readyQueueProvider(state);
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Reload a conversation with a queued prompt",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const held = await state.queue([reply], "held");
    await prompt(page, turn);
    const status = page.locator(`[data-session="${id}"]`);
    await expect(status).toHaveAttribute("data-status", "busy");
    const first = "This earlier queued send must drain after reload.";
    const firstReply = "The restored first queue item ran once.";
    await state.queue([firstReply]);
    await prompt(page, first);
    const firstRow = page.locator("[data-message][data-role=user]").filter({
      hasText: first,
    });
    await expect(firstRow.getByText(waitingLabel)).toBeVisible();
    const firstID = await firstRow.getAttribute("data-message");
    expect(firstID).toBeTruthy();
    const text = "The queued prompt survives reload";
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 47;
      canvas.height = 31;
      canvas.getContext("2d")!.fillRect(2, 3, 6, 7);
      return canvas.toDataURL("image/png");
    });
    const bytes = image.split(",")[1];
    await upload(page, [{
      name: "queued-proof.png",
      mime: "image/png",
      bytes,
    }]);
    await expect(readyChips(page)).toHaveCount(1);
    await prompt(page, text);
    const row = page.locator("[data-message][data-role=user]").filter({
      hasText: text,
    });
    const recall = row.getByRole("button", { name: "Recall", exact: true });
    await expect(recall).toBeVisible();
    const messageID = await row.getAttribute("data-message");
    const attempts = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        frame.params?.messageID === messageID
      ).length;
    const originalAttempts = attempts();
    // Snow Leopard packet 1 / 2.222: the server, not the reload checkpoint,
    // owns an item once the bubble publishes Queued.
    expect(originalAttempts).toBe(1);
    const checkpoint = () =>
      page.evaluate(() => ({
        checkpoint: Object.entries(sessionStorage).find(([key]) =>
          key.startsWith("otk.reload.v1:")
        )?.[1],
        storage: [Object.values(sessionStorage), Object.values(localStorage)]
          .flat().join("\n"),
      }));
    await page.reload();
    await expect(row).toHaveAttribute("data-message", messageID!);
    await expect(recall).toBeVisible();
    // Reload can land at the tail, outside the first row's virtualized body.
    // Acquire by the original identity, then verify the rendered text and state.
    const restoredFirst = page.locator(`[data-message="${firstID}"]`);
    await restoredFirst.scrollIntoViewIfNeeded();
    await expect(restoredFirst).toContainText(first);
    await expect(restoredFirst.getByText(waitingLabel))
      .toBeVisible();
    const saved = await checkpoint();
    expect(saved.checkpoint ?? "").not.toContain(first);
    expect(saved.checkpoint ?? "").not.toContain(text);
    expect(saved.checkpoint ?? "").not.toContain("queued-proof.png");
    expect(saved.storage).not.toContain(bytes);
    await input(page).fill("Draft typed after reload");
    await recall.click();
    // D116/addendum 5: Recall appends to the open draft, preserving its identity.
    await expectPrompt(input(page), `Draft typed after reload\n\n${text}`);
    await expect(readyChips(page)).toHaveCount(1);
    await expect(readyChips(page).locator("img")).toHaveAttribute("src", image);
    await expect(status).toHaveAttribute("data-status", "busy");
    await state.release(held.gate);
    await settledNativeReply(state, id, reply);
    await settledNativeReply(state, id, firstReply);
    expect(attempts()).toBe(originalAttempts);
    const native = await messages(state, id);
    expect(JSON.stringify(native)).not.toContain(text);
    expect(native.filter(({ info }) => info.id === firstID)).toHaveLength(1);
  },
);

function encodeLegacyCheckpoint(value: unknown): unknown[] {
  if (Array.isArray(value)) return ["array", value.map(encodeLegacyCheckpoint)];
  if (value && typeof value === "object") {
    return [
      "object",
      Object.entries(value).map(([key, item]) => [
        key,
        encodeLegacyCheckpoint(item),
      ]),
    ];
  }
  return ["value", value];
}

test(
  "composer.reload-recovers-absent-forwarded-send-with-queued-input",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    await readyQueueProvider(state);
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Interrupted handoff",
    });
    const frames = await wire(page);
    await openSession(state, page, id);

    const stranded = "This interrupted send must not be replayed.";
    const followups = [
      "The first queued follow-up.",
      "The second queued follow-up.",
    ];
    const delivered = "A previously delivered prompt must not be replayed.";
    const answers = ["The first follow-up ran.", "The second follow-up ran."];
    const target = { sidecarId: "local", sessionID: id };
    const sessionKey = `local/${id}`;
    const clientID = crypto.randomUUID();
    const ids = [stranded, ...followups, delivered].map((_, index) =>
      `msg_${(Date.now() * 4096 + index).toString(16)}${
        crypto.randomUUID().replaceAll("-", "").slice(0, 14)
      }`
    );
    const empty = { input: "", chips: [], mode: "normal" };
    await state.queue(["The prior prompt ran once."]);
    await state.native(`/session/${id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: delivered }],
    });
    await settledNativeReply(state, id, "The prior prompt ran once.");
    const nativeUsers = async () =>
      (await messages(state, id)).filter(({ info }) => info.role === "user")
        .map(({ info }) => info.id);
    const priorUsers = await nativeUsers();
    expect(priorUsers).toHaveLength(1);
    const [deliveredID] = priorUsers;
    ids[3] = deliveredID;
    const intents = ids.map(() => ({ clientID, key: crypto.randomUUID() }));

    // Seed the previous page's tab checkpoint before the new document reads it.
    // No mutation created these messages: the evidence source is real native
    // history (and, on V2, the real native inbox).
    const checkpoint = JSON.stringify(encodeLegacyCheckpoint(Object.entries({
      drafts: {
        drafts: [[sessionKey, empty]],
        sends: [{
          key: sessionKey,
          revision: 1,
          items: [[ids[0], {
            draft: { ...empty, input: stranded },
            waiting: true,
            vacancy: 1,
            intent: intents[0],
            offer: { kind: "uncertain" },
          }]],
        }],
        reverts: [],
      },
      "send-lifecycle": [{
        target,
        sends: [stranded, ...followups, delivered].map((text, i) => ({
          id: intents[i].key,
          messageID: ids[i],
          intent: intents[i],
          forwarded: i === 0,
          attempted: i === 0,
          phase: i === 0 ? "unconfirmed" : "queued",
          prompt: {
            sessionID: id,
            mode: "normal",
            delivery: "idle",
            parts: [{ kind: "text", text }],
          },
          ...(i === 0
            ? {
              failure: {
                code: "native.unknown",
                diagnosticID: crypto.randomUUID(),
                retry: "none",
                facts: { outcome: "unknown" },
              },
            }
            : {}),
        })),
      }],
    })));
    await page.addInitScript(({ checkpoint, origin }) => {
      const marker = "test-seeded-absent-forwarded-send";
      if (sessionStorage.getItem(marker)) return;
      sessionStorage.setItem(marker, "yes");
      sessionStorage.setItem(
        `otk.reload.v1:${new URL("/api/", origin)}`,
        checkpoint,
      );
    }, { checkpoint, origin: state.url });

    expect(await nativeUsers()).toEqual([deliveredID]);
    if (state.controller.info!.version === "2.2.6") {
      expect(await state.native(`/session/${id}/inbox`)).toEqual([]);
    }
    for (const answer of answers) await state.queue([answer]);
    frames.hold((frame, request) =>
      frame.t === "request.result" && request?.method === "storage.reconcile"
    );
    await page.reload();

    const recover = page.getByRole("button", {
      name: "Recover draft",
      exact: true,
    });
    await expect.poll(() => frames.held.length).toBeGreaterThan(0);
    await expect(recover).toHaveCount(0);
    await input(page).fill("Editable before reconciliation");
    await expectPrompt(input(page), "Editable before reconciliation");
    await input(page).fill("");
    expect(await nativeUsers()).toEqual([deliveredID]);
    frames.release();
    await expect(
      recover,
      "the absent forwarded send is recoverable after reload",
    )
      .toBeVisible();
    await expect(page.getByRole("button", { name: "Check send", exact: true }))
      .toHaveCount(0);
    await expectPrompt(input(page), "");
    for (const answer of answers) await settledNativeReply(state, id, answer);
    expect((await nativeUsers()).sort()).toEqual(ids.slice(1).sort());
    expect(
      frames.sent.filter(({ frame }) =>
        frame.ref?.key === intents[0].key && frame.t === "request" ||
        [ids[0], deliveredID].includes(String(frame.params?.messageID)) &&
          ["session.prompt", "session.outbox.enqueue"].includes(
            frame.method ?? "",
          )
      ),
    ).toEqual([]);
    await recover.click();
    await expectPrompt(input(page), stranded);
    await expect(recover).toHaveCount(0);
  },
);

test(
  "composer.reload-keeps-an-orphan-draft-until-explicit-transfer",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Recovery destination",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const target = { sidecarId: "removed-server", sessionID: id };
    const { id: retired } = await state.native<{ id: string }>(
      "/session",
      "POST",
      {
        title: "Deleted source",
      },
    );
    await state.native(`/session/${retired}`, "DELETE");
    const messageID = "msg_12345678901234567890";
    const text = "Draft from the removed server";
    const checkpoint = JSON.stringify(encodeLegacyCheckpoint(Object.entries({
      "send-lifecycle": [target, { sidecarId: "local", sessionID: retired }]
        .map((source) => ({
          target: source,
          sends: [{
            id: messageID,
            messageID,
            forwarded: true,
            attempted: true,
            phase: "unconfirmed",
            prompt: {
              sessionID: source.sessionID,
              mode: "normal",
              parts: [{ kind: "text", text }],
            },
          }],
        })),
    })));
    await page.addInitScript(({ checkpoint, origin }) => {
      if (sessionStorage.getItem("test.seeded-orphan-draft")) return;
      sessionStorage.setItem("test.seeded-orphan-draft", "yes");
      sessionStorage.setItem(
        `otk.reload.v1:${new URL("/api/", origin)}`,
        checkpoint,
      );
    }, { checkpoint, origin: state.url });
    await page.reload();
    const put = page.getByRole("button", {
      name: "Put in composer",
      exact: true,
    });
    await expect(put).toHaveCount(2);
    const deletedNotice = page.getByRole("button", {
      name: "Discard",
      exact: true,
    });
    await expect(page.getByText("From a removed server", { exact: true }))
      .toHaveCount(1);
    await expect(page.getByText("From a deleted session", { exact: true }))
      .toHaveCount(1);
    await deletedNotice.last().click();
    await expect(put).toHaveCount(1);
    await page.context().grantPermissions([
      "clipboard-read",
      "clipboard-write",
    ]);
    await page.getByRole("button", { name: "Copy", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(text);
    await page.reload();
    await expect(put).toBeVisible();
    await input(page).fill("Current draft");
    await put.click();
    await expectPrompt(input(page), `Current draft\n\n${text}`);
    await expect(put).toHaveCount(0);
    await page.reload();
    await expectPrompt(input(page), `Current draft\n\n${text}`);
    await expect(put).toHaveCount(0);
    expect(
      frames.sent.filter(({ frame }) =>
        ["session.prompt", "session.outbox.enqueue"].includes(
          frame.method ?? "",
        )
      ),
    ).toEqual([]);
  },
);

test(
  "composer.quarantined-checkpoint-exports-without-blocking-new-drafts",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Checkpoint recovery",
    });
    await openSession(state, page, id);
    const raw = ' \r\n["incomplete saved draft\u0000';
    await page.addInitScript(({ origin, raw }) => {
      const marker = "test-seeded-opaque-checkpoint";
      if (sessionStorage.getItem(marker)) return;
      sessionStorage.setItem(marker, "yes");
      sessionStorage.setItem(`otk.reload.v1:${new URL("/api/", origin)}`, raw);
    }, { origin: state.url, raw });
    const notice = page.getByText(
      "Unreadable tab checkpoint saved separately",
      {
        exact: true,
      },
    );
    await page.reload();
    await expect(notice).toHaveCount(1);
    await input(page).fill("New draft after quarantine");
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export", exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(
      /^otk-checkpoint-\d{4}-\d{2}-\d{2}\.bin$/,
    );
    expect(await readFile(await download.path(), "utf8")).toBe(raw);
    await page.reload();
    await expect(notice).toHaveCount(1);
    await expectPrompt(input(page), "New draft after quarantine");
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await page.reload();
    await expect(notice).toHaveCount(0);
    await expectPrompt(input(page), "New draft after quarantine");
  },
);

test("composer.unavailable-send-reload-notice-once", tags, async ({
  isolatedState: state,
  page,
}) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Release notes",
  });
  const task = "Review the release";
  await state.product("tasks.create", {
    directory: state.directory,
    name: task,
    sessions: [id],
  });
  const frames = await wire(page);
  const missing = "ses_staleUnavailablePrompt";
  const text = "Keep this unsent text in its original draft";
  const target = { sidecarId: "local", sessionID: missing };
  const messageID = "msg_staleUnavailablePrompt";
  const key = `local/${missing}`;
  const empty = { input: "", chips: [], mode: "normal" };
  await openSession(state, page, id);
  // Seed one pre-existing checkpoint, not a Send in this page. On all later
  // reloads the application's real beforeunload checkpoint is the only writer.
  const saved = JSON.stringify(encodeLegacyCheckpoint(Object.entries({
    drafts: {
      drafts: [[key, empty]],
      sends: [{
        key,
        revision: 1,
        items: [[messageID, {
          draft: { ...empty, input: text },
          waiting: true,
          vacancy: 1,
        }]],
      }],
      reverts: [],
    },
    "send-lifecycle": [{
      target,
      sends: [{
        id: "stale-unavailable-send",
        messageID,
        phase: "preparing",
        forwarded: false,
        attempted: false,
      }],
    }, {
      target: { sidecarId: "local", sessionID: id },
      sends: [{
        id: "stale-known-send",
        phase: "preparing",
        forwarded: false,
        attempted: false,
      }],
    }],
  })));
  await page.addInitScript(({ saved, origin }) => {
    if (sessionStorage.getItem("test-seeded-unavailable-send")) return;
    sessionStorage.setItem("test-seeded-unavailable-send", "yes");
    sessionStorage.setItem(`otk.reload.v1:${new URL("/api/", origin)}`, saved);
  }, { saved, origin: state.url });
  const notices = page.locator(".otk-toast").filter({
    has: page.getByText("Prompt not sent", { exact: true }),
  });
  await page.reload();
  await expect(notices).toHaveCount(2);
  const { card: known } = await expectOtkNotice(page, {
    title: "Prompt not sent",
    text: "Release notes",
    kind: "warning",
    lifetime: "sticky",
  });
  await expect(known.locator(".otk-toast-project-name")).toBeVisible();
  await expect(known.locator(".otk-toast-task")).toHaveText(task);
  await expect(known.locator(".otk-toast-session")).toHaveText("Release notes");
  const { card: notice, close } = await expectOtkNotice(page, {
    title: "Prompt not sent",
    text: "Unknown session",
    kind: "warning",
    lifetime: "sticky",
    reason: "The page reloaded before this message was sent.",
    inspectDetails: async (details) => {
      await expect(details.getByText(missing, { exact: true })).toBeVisible();
    },
  });
  await expect(notice).not.toContainText(missing);
  await close.click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(input(page)).toBeAttached();
  // Leaving the other notice open is not permission to publish it again.
  await expect(notices).toHaveCount(0);
  // D117: preserve the legacy recovery witness in the new write-through owner.
  const checkpoint = await page.evaluate(() =>
    [...Object.entries(sessionStorage), ...Object.entries(localStorage)]
      .filter(([key]) => key.startsWith("otk.reload.v1:"))
      .map(([, value]) => value).join("\n")
  );
  expect(checkpoint).toContain(text);
  expect(checkpoint).not.toContain("stale-unavailable-send");
  expect(frames.sent.some(({ frame }) => frame.method === "session.prompt"))
    .toBe(false);
});

test("composer.native-client-wins-idle-handoff", tags, async ({
  isolatedState: state,
  page,
}) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Competing native send",
  });
  const frames = await wire(page);
  await openSession(state, page, id);
  const status = page.locator(`[data-session="${id}"]`);
  const setupReply = "The initial turn is complete.";
  const setup = await state.queue([setupReply], "held");
  await prompt(page, "Set the same model and agent for the race.");
  await expect.poll(
    () =>
      frames.received.some((frame) =>
        hasSessionNativeWorkPatch(frame as unknown as ServerFrame, id)
      ),
    { message: "Initial session work is published to the browser" },
  ).toBe(true);
  // Observe busy first so the idle check cannot match the pre-turn render.
  await expect(status).toHaveAttribute("data-status", "busy");
  await state.release(setup.gate);
  await settledNativeReply(state, id, setupReply);
  await expect(status).toHaveAttribute("data-status", "idle");
  frames.hold((frame) =>
    frame.t === "inbox.patch" || frame.t === "inbox.snapshot"
  );
  const external = "Another client started work first.";
  const held = await state.queue(["The other client's turn finished."], "held");
  await state.native(`/session/${id}/prompt_async`, "POST", {
    parts: [{ type: "text", text: external }],
  });
  await expect.poll(async () =>
    (await providerRequests(state)).some((body) => body.includes(external))
  ).toBe(true);
  await expect.poll(
    () =>
      frames.held.some(({ frame }) =>
        hasSessionNativeWorkPatch(frame as unknown as ServerFrame, id)
      ),
    { message: "Competing session work is held from the browser" },
  ).toBe(true);
  const text = "Keep this exact send when idle evidence races.";
  const row = page.locator("[data-message][data-role=user]").filter({
    hasText: text,
  });
  // 2.150 and Snow Leopard packet 1: a busy session keeps the input in
  // the outbox. A readiness check that never posts is not a failed send.
  await state.queue(["The same queued input ran once."]);
  await expect(status).toHaveAttribute("data-status", "idle");
  await prompt(page, text);
  await expect(row.getByText(waitingLabel)).toBeVisible();
  const messageID = await row.getAttribute("data-message");
  expect(messageID).toBeTruthy();
  await expectPrompt(input(page), "");
  expect(
    (await messages(state, id)).filter(({ info }) => info.id === messageID),
  ).toHaveLength(0);
  frames.release();
  await state.release(held.gate);
  await settledNativeReply(state, id, "The same queued input ran once.");
  await expect(status).toHaveAttribute("data-status", "idle");
  expect(
    frames.sent.filter(({ frame }) =>
      frame.method === "session.outbox.enqueue" &&
      frame.params?.messageID === messageID
    ),
  ).toHaveLength(1);
  expect(
    (await messages(state, id)).filter(({ info }) => info.id === messageID),
  ).toHaveLength(1);
});

test.describe("V2 native delivery options", () => {
  test.use({ profile: "composer-plan" });
  test("composer.queued-selection-changes-only-at-its-turn", tags, async ({
    isolatedState: state,
    page,
  }) => {
    const v2 = state.controller.info!.version === "2.2.6";
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Queued selection change",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const pick = async (agent: string) => {
      await page.locator(".otk-agent-picker > button").click();
      await page.locator(
        `.otk-agent-picker [data-picker-key="${agent}"] .otk-picker-option`,
      ).click();
    };
    const queued = (text: string) =>
      page.locator("[data-role=user]").filter({ hasText: text })
        .getByText(waitingLabel);
    const native = () => state.native<{ agent: string }>(`/session/${id}`);
    const queue = (chunks: string[], gate?: "held") =>
      state.controller.call<{ gate: string }>("queueScript", {
        lease: state.lease.lease,
        target: "selected",
        chunks,
        ...(gate ? { gate } : {}),
      });
    await pick("build");
    const held = await queue([reply], "held");
    await prompt(page, turn);
    await expect(page.locator(`[data-session="${id}"]`)).toHaveAttribute(
      "data-status",
      "busy",
    );
    const next = "Run the first queued check as Build.";
    const changed =
      "Plan the second queued check without changing the prior turn.";
    const first = await queue(["Build queue item finished."], "held");
    // Stock V2's selection hook enqueues a synthetic Steer reminder. With
    // ordinary input admitted as Queue, OpenCode may run that reminder first.
    if (v2) await queue(["Native Plan reminder acknowledged."]);
    await queue(["Plan queue item finished."]);
    await prompt(page, next);
    await expect(queued(next)).toBeVisible();
    await pick("plan");
    await prompt(page, changed);
    await expect(queued(changed)).toBeVisible();
    if (v2) expect((await native()).agent).toBe("build");
    const changes = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        frame.params?.agent === "plan"
      );
    // 2.222: plan input is durably queued, not a native selection change.
    expect(changes()).toHaveLength(1);
    await state.release(held.gate);
    await expect(queued(next)).toHaveCount(0);
    await expect(queued(changed)).toBeVisible();
    if (v2) expect((await native()).agent).toBe("build");
    expect(changes()).toHaveLength(1);
    expect(
      (await providerRequests(state, true)).some((body) =>
        body.includes(changed)
      ),
    ).toBe(false);
    await state.release(first.gate);
    await settledNativeReply(state, id, "Plan queue item finished.");
    if (v2) expect((await native()).agent).toBe("plan");
    expect(changes()).toHaveLength(1);
    if (v2) {
      await expect(page.locator(`[data-session="${id}"]`)).toHaveAttribute(
        "data-status",
        "idle",
      );
      const prompts = (await providerRequests(state, true)).map((body) => {
        const messages: { role: string; content: unknown }[] =
          JSON.parse(body).messages;
        const input = [...messages].reverse().find((message) =>
          message.role === "user"
        );
        if (!input) return "unexpected input";
        return [turn, next, changed].find((text) =>
          receivedPrompt([{ messages: [input] }], text)
        ) ??
          (JSON.stringify(input).includes("You are in Plan mode.")
            ? "native Plan reminder"
            : "unexpected input");
      });
      expect(prompts).toEqual([turn, next, "native Plan reminder", changed]);
    }
  });
});

test(
  "composer.palette-steers-at-the-next-step-after-held-tool",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    const v2 = state.controller.info!.version === "2.2.6";
    await readyQueueProvider(state);
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Steer through a held tool continuation",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const helperPrompt = "Wait for the controlled helper reply";
    await tool(state, "task", {
      subagent_type: "general",
      description: "Held helper",
      prompt: helperPrompt,
    });
    const held = await state.queue(["The helper is finished."], "held");
    const next = "Steer the next model step to summarize the helper.";
    const answer = "Steer reached the next step.";
    try {
      await prompt(page, turn);
      // Parent admission and the child's provider call are separate boundaries.
      await expectParentPromptReceipt(frames, id);
      await expectProviderUserInput(
        state,
        v2
          ? `You are a subagent spawned by another session.\n${helperPrompt}`
          : helperPrompt,
      );

      await input(page).fill(next);
      await state.queue([answer]);
      await expect(page.getByRole("button", { name: "Steer", exact: true }))
        .toHaveCount(0);
      await expect(page.getByRole("button", { name: "Send", exact: true }))
        .toHaveAccessibleDescription(/Send - queued until the reply finishes/);
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", {
        name: "Commands",
        exact: true,
      });
      await expect(palette).toBeVisible();
      const steer = palette.getByText("Steer: send to the running agent now", {
        exact: true,
      });
      if (v2) {
        await steer.click();
        const row = page.locator("[data-role=user]").filter({ hasText: next });
        await expect(row.getByText(/^Steering at the next step/)).toBeVisible();
        // Prompt ledger decision: Recall works until the native start, and a
        // pending V2 steer can still be cancelled by its exact ID.
        await expect(row.getByRole("button", { name: "Recall", exact: true }))
          .toBeEnabled();
        // The outbox publishes Steering before the final native POST fence.
        // Release the helper only after native has admitted the steer.
        const messageID = await row.getAttribute("data-message");
        // Prompt ledger: native admission is the record's accepted state.
        await expect.poll(() =>
          frames.received.some((frame) =>
            frame.t === "session.outbox" && frame.sessionID === id &&
            (frame.items as
              | { messageID: string; state: { phase: string } }[]
              | undefined)
              ?.some((item) =>
                item.messageID === messageID &&
                (item.state.phase === "accepted" ||
                  item.state.phase === "started")
              )
          )
        ).toBe(true);
        expect(
          frames.sent.filter(({ frame }) =>
            frame.method === "session.outbox.enqueue" &&
            frame.params?.delivery === "steer"
          ),
        ).toHaveLength(1);
      } else {
        await expect(steer).toHaveCount(0);
        await page.keyboard.press("Escape");
      }
      expect(
        (await providerRequests(state)).some((body) => body.includes(next)),
      )
        .toBe(false);
      expect(frames.sent.some(({ frame }) => frame.method === "session.abort"))
        .toBe(false);
    } finally {
      await state.release(held.gate);
    }

    await settledNativeReply(state, id, answer);
    if (!v2) {
      await expectPrompt(input(page), next);
      expect(
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        ),
      )
        .toHaveLength(1);
    } else {
      expect(
        (await providerRequests(state)).some((body) => body.includes(next)),
      )
        .toBe(true);
    }
  },
);

for (const width of [1280, 800]) {
  test(`composer.stop-keeps-the-primary-slot-at-${width}`, tags, async ({
    isolatedState: state,
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await readyQueueProvider(state);
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Composer actions retain their slots",
    });
    await openSession(state, page, id, {
      leftCollapsed: true,
      rightCollapsed: true,
    });
    await expect(input(page)).toBeEditable();
    const answer = "The controlled turn has settled.";
    const held = await state.queue([answer], "held");
    const row = page.locator(".otk-prompt-actions");
    const primary = row.locator(".otk-composer-submit button");
    const stop = row.locator('button[data-action="stop"]');
    const steer = page.getByRole("button", { name: "Steer", exact: true });
    const draft = "Keep this follow-up in the draft.";
    const geometry = () =>
      row.evaluate((row) => {
        const bounds = row.getBoundingClientRect();
        const primary = row.querySelector("[data-primary-action]")!;
        const { x, y, width, height } = primary.getBoundingClientRect();
        const buttons = Array.from(row.querySelectorAll("button")).filter(
          (button) =>
            !button.closest("[inert], [popover]") &&
            button.checkVisibility({ checkVisibilityCSS: true }),
        );
        return {
          primary: [x, y, width, height],
          row: [bounds.x, bounds.y, bounds.width, bounds.height],
          offRow: buttons.filter((button) => {
            const box = button.getBoundingClientRect();
            return Math.abs(box.y + box.height / 2 - (y + height / 2)) > 0.5 ||
              box.left < bounds.left || box.right > bounds.right;
          }).map((button) => button.getAttribute("aria-label")),
          hitsPrimary: primary.contains(document.elementFromPoint(
            x + width / 2,
            y + height / 2,
          )),
        };
      });
    let released = false;
    try {
      await expect(primary).toHaveCount(1);
      await expect(primary).toHaveAccessibleName("Send");
      const initial = await primary.elementHandle();
      await prompt(page, turn);
      await expectProviderUserInput(state, turn);
      await expect(primary).toHaveCount(1);
      await expect(primary).toHaveAccessibleName("Stop");
      await expect(stop).toBeEnabled();
      expect(await primary.evaluate((el, first) => el === first, initial))
        .toBe(true);
      await page.evaluate(() => document.fonts.ready);
      const before = await geometry();
      const unchanged = async () => {
        const actual = await geometry();
        return Math.max(
          ...actual.primary.map((value, index) =>
            Math.abs(value - before.primary[index]!)
          ),
          ...actual.row.map((value, index) =>
            Math.abs(value - before.row[index]!)
          ),
        );
      };
      await input(page).fill(draft);
      await expect(primary).toHaveAccessibleName("Send");
      await expect(primary).toBeEnabled();
      await expect(steer).toHaveCount(0);
      await expect(stop).toHaveCount(0);
      await expect.poll(async () => (await geometry()).offRow).toEqual([]);
      expect((await geometry()).hitsPrimary).toBe(true);
      await expect.poll(unchanged).toBeLessThanOrEqual(0.5);
      await input(page).fill("");
      await expect(primary).toHaveAccessibleName("Stop");
      await expect(primary).toBeEnabled();
      await expect(steer).toHaveCount(0);
      await expect(stop).toBeEnabled();
      await expect.poll(unchanged).toBeLessThanOrEqual(0.5);

      await input(page).fill(draft);
      await expect(primary).toHaveAccessibleName("Send");
      await expect(steer).toHaveCount(0);
      // Keep the same populated pane and draft across the run edge. An empty
      // session has its own centered composer layout, unrelated to Stop.
      const activeSend = (await geometry()).primary;
      await state.release(held.gate);
      released = true;
      await settledNativeReply(state, id, answer);
      await expect(steer).toHaveCount(0);
      await expect(stop).toHaveCount(0);
      await expect(primary).toBeEnabled();
      await expect(primary).toHaveAccessibleName("Send");
      expect(await primary.evaluate((el, first) => el === first, initial))
        .toBe(true);
      await expect.poll(async () =>
        Math.max(
          ...(await geometry()).primary.map((value, index) =>
            Math.abs(value - activeSend[index]!)
          ),
        )
      ).toBeLessThanOrEqual(0.5);
      await expect.poll(unchanged).toBeLessThanOrEqual(0.5);
    } finally {
      if (!released) await state.release(held.gate);
    }
  });
}

// 2.222 / Snow Leopard packet 1: lost browser delivery of an enqueue result
// is not uncertain native execution. Verify receipt custody independently.
test("composer.enqueue-receipt-lost-before-reload", tags, async ({
  isolatedState: state,
  page,
}) => {
  await readyQueueProvider(state);
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Reload before seeing the queue receipt",
  });
  const frames = await wire(page);
  await openSession(state, page, id);
  const held = await state.queue([reply], "held");
  const text = "The queued follow-up whose receipt was lost.";
  const answer = "The recovered queue item ran once.";
  const row = page.locator("[data-message][data-role=user]").filter({
    hasText: text,
  });
  try {
    await prompt(page, turn);
    await expectParentPromptReceipt(frames, id);
    await expectProviderUserInput(state, turn);
    await expect(page.locator(`[data-session="${id}"]`)).toHaveAttribute(
      "data-status",
      "busy",
    );
    const before = frames.sent.length;
    frames.hold((frame, request) =>
      frame.t === "session.outbox" && frame.sessionID === id ||
      frame.t === "request.result" &&
        request?.method === "session.outbox.enqueue"
    );
    await state.queue([answer]);
    await prompt(page, text);
    await expect(row.getByText("Sending to OTK", { exact: true }))
      .toBeVisible();
    const messageID = await row.getAttribute("data-message");
    expect(messageID).toBeTruthy();
    const browserOwnsPrompt = () =>
      page.evaluate(
        (id) =>
          [...Object.entries(sessionStorage), ...Object.entries(localStorage)]
            .some(([key, value]) =>
              key.startsWith("otk.reload.v1:") &&
              value.includes(JSON.stringify(["value", id]))
            ),
        messageID,
      );
    await expect.poll(() =>
      frames.held.some(({ frame, request }) =>
        request?.params?.messageID === messageID &&
        (frame.outcome as { ok?: boolean } | undefined)?.ok === true
      )
    ).toBe(true);
    expect(await browserOwnsPrompt()).toBe(true);
    assertPromptCustody({
      composer: (await promptValue(input(page))).includes(text),
      bubbles: await row.count(),
      browser: await browserOwnsPrompt(),
      serverReceipt: false,
    });

    // Drop the first document's receipt and publication. Hold the new outbox
    // view until we observe the exact-ID lookup, not a replacement Send.
    frames.held.splice(0);
    const isExactOutboxLookup = (request?: Frame) =>
      request?.method === "storage.reconcile" &&
      Array.isArray(request.params?.probes) &&
      request.params.probes.some((probe) =>
        probe.kind === "outbox" && probe.sessionID === id &&
        probe.messageID === messageID
      );
    frames.hold((frame, request) =>
      frame.t === "session.outbox" && frame.sessionID === id ||
      frame.t === "request.result" &&
        isExactOutboxLookup(request)
    );
    await page.reload();
    await expect.poll(() =>
      frames.held.some(({ frame, request }) =>
        isExactOutboxLookup(request) &&
        (frame.outcome as { ok?: boolean } | undefined)?.ok === true
      )
    ).toBe(true);
    await expect(row.getByText("Sending to OTK", { exact: true }))
      .toBeVisible();
    expect(await browserOwnsPrompt()).toBe(true);
    const statusIndex = frames.held.findIndex(({ request }) =>
      isExactOutboxLookup(request)
    );
    const original = await row.elementHandle();
    // Deliver only the exact-ID reply. The subscription cannot supply the row.
    frames.held.splice(statusIndex, 1)[0].deliver();
    await expect(row.getByText(waitingLabel)).toBeVisible();
    await expect(row).toHaveAttribute("data-message", messageID!);
    expect(await row.evaluate((node, initial) => node === initial, original))
      .toBe(true);
    await expect.poll(browserOwnsPrompt).toBe(false);
    assertPromptCustody({
      composer: (await promptValue(input(page))).includes(text),
      bubbles: await row.count(),
      browser: await browserOwnsPrompt(),
      serverReceipt: true,
    });
    const enqueues = frames.sent.slice(before).filter(({ frame }) =>
      frame.method === "session.outbox.enqueue"
    );
    expect(enqueues).toHaveLength(1);
    expect(enqueues[0].frame.params?.messageID).toBe(messageID);
  } finally {
    frames.release();
    await state.release(held.gate);
  }
  await settledNativeReply(state, id, answer);
  const native = (await messages(state, id)).filter(({ info, parts }) =>
    info.role === "user" && parts.some((part) => part.text === text)
  );
  await expect(row).toHaveAttribute("data-send-state", "committed");
  expect(native.map(({ info }) => info.id)).toEqual([
    await row.getAttribute("data-message"),
  ]);
});

for (const reconnect of [false, true]) {
  test(
    reconnect
      ? "composer.enqueue-receipt-recovers-after-socket-loss"
      : "composer.held-enqueue-receipt-keeps-the-sending-bubble",
    tags,
    async ({ isolatedState: state, page }, info) => {
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: "Observe the original send",
      });
      const frames = await wire(page);
      await openSession(state, page, id);
      const text = "Confirm this exact send identity.";
      const answer = "I received the prompt.";
      await state.queue([answer]);
      frames.hold((frame, request) =>
        frame.t === "content" || frame.t === "load.chunk" ||
        frame.t === "request.result" &&
          request?.method === "session.outbox.enqueue"
      );
      await prompt(page, text);
      await settledNativeReply(state, id, answer);
      const row = page.locator("[data-role=user]").filter({ hasText: text });
      await expect(row.getByText("Sending to OTK", { exact: true }))
        .toBeVisible();
      // D116 supersedes the old before-receipt composer assertion. The same
      // unsettled message renders only in its bubble after the synchronous write.
      await expectPrompt(input(page), "");
      await expect(row).toHaveCount(1);
      const messageID = await row.getAttribute("data-message");
      const browserOwnsPrompt = () =>
        page.evaluate(
          (id) =>
            [...Object.entries(sessionStorage), ...Object.entries(localStorage)]
              .some(([key, value]) =>
                key.startsWith("otk.reload.v1:") &&
                value.includes(JSON.stringify(["value", id]))
              ),
          messageID,
        );
      const retained = await page.evaluate(
        ({ id, text }) =>
          [...Object.entries(sessionStorage), ...Object.entries(localStorage)]
            .some(([key, value]) =>
              key.includes('/input/["prompts",') &&
              value.includes(JSON.stringify(["value", id])) &&
              value.includes(JSON.stringify(["value", "sending"])) &&
              value.includes(JSON.stringify(["value", text]))
            ),
        { id: messageID, text },
      );
      expect(retained).toBe(true);
      assertPromptCustody({
        composer: (await promptValue(input(page))).includes(text),
        bubbles: await row.count(),
        browser: await browserOwnsPrompt(),
        serverReceipt: false,
      });
      await captureStates(state, page, info, "enqueue-receipt-pending");
      if (reconnect) {
        frames.held.splice(0);
        frames.close();
      }
      frames.release();
      await expectPrompt(input(page), "");
      await expect(row).toHaveAttribute("data-message", messageID!);
      await expect(page.getByText(answer, { exact: true })).toBeVisible();
      await expect.poll(browserOwnsPrompt).toBe(false);
      assertPromptCustody({
        composer: (await promptValue(input(page))).includes(text),
        bubbles: await row.count(),
        browser: await browserOwnsPrompt(),
        serverReceipt: true,
      });
      expect(
        new Set(
          frames.sent.filter(({ frame }) =>
            frame.method === "session.outbox.enqueue"
          ).map(({ frame }) => frame.ref?.key),
        ).size,
      ).toBe(1);
      expect(
        (await messages(state, id)).filter(({ info }) => info.id === messageID),
      ).toHaveLength(1);
    },
  );
}
