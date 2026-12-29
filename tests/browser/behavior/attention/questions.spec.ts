// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession } from "../../fixtures/wire.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import {
  expandTool,
  openLatestWork,
  revealAcquired,
  sessionStatus,
} from "../../pages/transcript.ts";
import {
  primary,
  prompt,
  questions,
  reply,
  seed,
  tool,
} from "../../pages/attention.ts";

test.use({ profile: "contract-attention-native" });

test("attention.answered-question-stays-visible-after-permission-split", {
  tag: ["@attention", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const session = await seed(state, "Question after three silent tool turns");
  await openSession(state, page, session.id);
  const continuation = "Here is the same thing in plain words.";
  const permission = page.locator(".otk-permission-dock");
  const commands = ["echo first", "echo second", "echo third"];
  for (const command of commands) {
    await tool(state, "bash", { command, description: command });
  }
  await tool(state, "question", { questions: [questions[0]] });
  await state.queue([continuation]);
  await prompt(page, "Run three checks, ask a question, then continue");

  for (const command of commands) {
    await expect(permission.locator(".otk-permission-command")).toHaveText(
      command,
    );
    await permission.getByRole("button", { name: "Allow once" }).click();
  }
  const dock = page.getByRole("region", { name: "Pending question" });
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  const exchange = transcript.locator(".otk-question-exchange");
  await expect(dock.getByRole("button", { name: /^Typed/ })).toBeVisible();
  await expect(exchange).toHaveCount(0);
  const pendingReply = transcript.locator("article[data-role=assistant]")
    .last();
  await pendingReply.evaluate((article) => {
    article.setAttribute("data-test-pending", "");
  });
  await dock.getByRole("button", { name: /^Typed/ }).click();
  await dock.getByRole("button", { name: "Send answer", exact: true }).click();
  await expect(exchange.getByText("Choose the output")).toBeVisible();
  await expect(exchange.locator(".otk-user-bubble")).toHaveText("Typed");
  await expect(
    transcript.locator("article[data-test-pending]").locator(
      ".otk-question-exchange",
    ),
  ).toBeVisible();
  await reply(page, session.id, continuation);

  const history = await state.product("session.messages", {
    sessionID: session.id,
  });
  if ("items" in history) {
    await info.attach("question-boundaries", {
      body: JSON.stringify({
        boundaries: history.questionTurns ?? [],
        rows: history.items.map((message) => ({
          id: message.id,
          role: message.role,
          tools: message.parts.flatMap((part) =>
            part.kind === "tool"
              ? [{ tool: part.call.tool, id: part.call.callID }]
              : []
          ),
        })),
      }),
      contentType: "application/json",
    });
  }
  const fold = page.getByRole("button", { name: /^3 silent turns/ });
  await expect(fold).toBeVisible();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(exchange.locator("dd")).toHaveCSS("justify-self", "end");
  const prose = transcript.getByText(continuation, { exact: true });
  const order = await exchange.evaluate((record) => {
    const transcript = record.closest(".otk-messages")!;
    const replies = Array.from(
      transcript.querySelectorAll("article[data-role=assistant]"),
    );
    const nextReply = replies[
      replies.findIndex((reply) => reply.contains(record)) + 1
    ];
    return {
      nextReply: nextReply?.textContent,
      recordBottom: record.getBoundingClientRect().bottom,
    };
  });
  expect(order.nextReply).toContain(continuation);
  expect(order.recordBottom).toBeLessThan((await prose.boundingBox())!.y);
});

test("attention.question-dismiss-moves-typed-answer-to-composer", {
  tag: ["@attention", "@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const asking = await seed(state, "Dismiss with an unsent answer");
  await openSession(state, page, asking.id);
  await tool(state, "question", { questions: [questions[0]] });
  await prompt(page, "Ask for an answer");
  const dock = page.getByRole("region", {
    name: "Pending question",
    exact: true,
  });
  await dock.getByRole("button", { name: /Type your own answer/ }).click();
  await dock.locator("textarea[name=question-answer]").fill(
    "Keep this unsent answer",
  );
  await dock.getByRole("button", { name: "Hide", exact: true }).click();
  const hidden = page.getByRole("region", { name: "Pending question" });
  await expect(hidden.getByRole("button", { name: "Show", exact: true }))
    .toBeVisible();
  await expect(hidden.getByRole("heading", { name: "Choose the output" }))
    .toBeVisible();
  await expectPrompt(promptBox(page), "");
  await hidden.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expectPrompt(promptBox(page), "Keep this unsent answer");
  await expect.poll(async () => {
    const active = await state.native<Record<string, { type: string }>>(
      "/session/status",
    );
    return active[asking.nativeID]?.type ?? "idle";
  }).toBe("idle");
  await sessionStatus(page, asking.id, "idle");
  await expect(page.getByRole("button", { name: "Stop", exact: true }))
    .toBeHidden();
  await state.queue(["New turn received."]);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await reply(page, asking.id, "New turn received.");
});

test("attention.question-answer-survives-session-switch", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const other = await seed(state, "Other session");
  const asking = await seed(state, "Asking session");
  let forward: (() => void) | undefined;
  let releaseResult: (() => void) | undefined;
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  await page.routeWebSocket("**/ws", (browser) => {
    const server = browser.connectToServer();
    let key: string | undefined;
    browser.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "request" && frame.method === "question.reply") {
        key = frame.ref.key;
        forward = () => server.send(message);
      } else server.send(message);
    });
    server.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (key && frame.t === "request.result" && frame.ref.key === key) {
        releaseResult = () => browser.send(message);
      } else browser.send(message);
    });
  });
  await openSession(state, page, other.id);
  await openSession(state, page, asking.id);
  await tool(state, "question", { questions: [questions[0]] });
  await state.queue(["Answer received."]);
  await prompt(page, "Ask for a choice");
  const dock = page.getByRole("region", { name: "Pending question" });
  const rail = dock.locator(".otk-dot-rail");
  await expect(rail).toHaveAttribute("data-variant", "arrival");
  const yellow = await page.locator("html").evaluate((root) =>
    getComputedStyle(root).getPropertyValue("--status-light-finished").trim()
  );
  expect(yellow).not.toBe("");
  await expect(rail).toHaveCSS("--rail-sweep-ink", yellow);
  await expect(rail).not.toHaveAttribute("data-state", "running");
  await dock.getByRole("button", { name: /Typed/ }).click();
  await expect(dock.getByRole("tab")).toHaveCount(0);
  await dock.getByRole("button", { name: "Send answer", exact: true }).click();
  try {
    await expect.poll(() => !!forward).toBe(true);
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(1);
    await page.locator(`[data-session="${other.id}"]`).click();
    expect(dialogs).toEqual([]);
    await expect(page).toHaveURL(new RegExp(`${other.id}$`));
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(0);
    await page.locator(`[data-session="${asking.id}"]`).click();
    await expect(dock).toBeVisible();
    await expect(dock.getByText("Typed", { exact: true })).toBeVisible();
    await expect(dock.getByRole("button", { name: "Send answer", exact: true }))
      .toBeDisabled();
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(1);
    if (info.project.name.startsWith("oc-2.")) {
      for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await info.attach(`answer-pending-${theme}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
      }
    }
    forward!();
    forward = undefined;
    await expect.poll(() => !!releaseResult).toBe(true);
    await expect(dock).toHaveCount(0);
    await expect(page.getByText(/^Sending answer(?:\.\.\.)?$/)).toHaveCount(0);
  } finally {
    forward?.();
    releaseResult?.();
  }
  await reply(page, asking.id, "Answer received.");
  expect(dialogs).toEqual([]);
});

test("attention.question-keyboard-multi-custom-confirm-and-real-rejection", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await seed(state, "Questions");
  await openSession(state, page, session.id);
  await tool(state, "question", { questions });
  await state.queue(["Answers recorded."]);
  await prompt(page, "Ask the interaction questions");
  const dock = page.locator(".otk-question-dock");
  const items = dock.locator(".otk-question-item");
  const rendering = items.nth(0);
  const details = items.nth(1);
  const renderingTitle = rendering.getByRole("button", { name: /^Rendering/ });
  const detailsTitle = details.getByRole("button", { name: /^Details/ });
  await expect(items).toHaveCount(2);
  await expect(renderingTitle).toHaveAttribute("aria-expanded", "true");
  await expect(detailsTitle).toHaveAttribute("aria-expanded", "false");
  await expect(rendering.getByRole("button", { name: /^Typed/ })).not
    .toContainText("1.");
  await expect(
    page.getByRole("button", { name: "Dismiss", exact: true }),
  ).toHaveAccessibleDescription("Dismiss - ends the agent's run");
  await expect(
    page.getByRole("button", { name: "Hide", exact: true }),
  )
    .toBeVisible();
  await expect(page.locator(".otk-question-actions")).not.toContainText("j/k");
  await expectPrompt(promptBox(page), "");
  await expect(rendering.locator(".otk-question-text")).toContainText(
    "Choose the output",
  );
  await expect(promptBox(page)).toBeEditable();
  // A native session update changes the header text without leaving the question.
  await state.product("session.rename", {
    sessionID: session.id,
    title: "Questions updated",
  });
  await expect(dock.locator(".otk-question-place"))
    .toContainText("Questions updated");
  await renderingTitle.press("1");
  await expect(rendering.getByRole("button", { name: /^Typed/ }))
    .toHaveAttribute(
      "aria-pressed",
      "true",
    );
  await expect(page.locator(primary)).toBeDisabled();
  await dock.getByRole("button", { name: "Next unanswered" }).click();
  await expect(detailsTitle).toBeFocused();
  await expect(renderingTitle).toHaveAttribute("aria-expanded", "true");
  await expect(detailsTitle).toHaveAttribute("aria-expanded", "true");
  await expect(details.getByText("Choose any that apply.")).toBeVisible();
  await page.keyboard.press("2");
  await expect(details.getByRole("button", { name: /^Tools/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await details.locator("[data-question-row]").last().click();
  await details.locator("textarea[name=question-answer]").fill("Custom detail");
  await page.keyboard.press("Enter");
  await expect(page.locator(primary)).toBeFocused();
  await expect(details.getByRole("button", { name: /^Tools/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await dock.getByRole("button", { name: "Collapse all" }).click();
  await expect(rendering.locator(".otk-question-answer-preview")).toHaveText(
    "Typed",
  );
  await expect(details.locator(".otk-question-answer-preview"))
    .toHaveText("Tools, Custom detail");
  await expect(dock.getByRole("button", { name: "Next unanswered" }))
    .toHaveCount(0);
  await dock.getByRole("button", { name: "Expand all" }).click();
  await expect(renderingTitle).toHaveAttribute("aria-expanded", "true");
  await expect(detailsTitle).toHaveAttribute("aria-expanded", "true");
  await renderingTitle.click();
  await expect(detailsTitle).toHaveAttribute("aria-expanded", "true");
  await info.attach("question-a3-multi-pending", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await expect(page.locator(primary)).toHaveText("Send answers");
  await page.locator(primary).click();
  await expect(page.locator(".otk-question-dock")).toHaveCount(0);
  await reply(page, session.id, "Answers recorded.");
  await openLatestWork(page);
  await page.locator("[data-tool=question] .otk-tool-toggle").click();
  await expect(page.locator(".otk-questions")).toContainText("Typed");
  await expect(page.locator(".otk-questions .otk-user-bubble"))
    .toHaveText(["Typed", "Tools Custom detail"]);
  // The answer detail can move the WP6 reply's prose outside the reader window.
  await revealAcquired(page, '[data-role="assistant"] .otk-text');
  await reply(page, session.id, "Answers recorded.");
  const history = await state.native<
    {
      parts: {
        tool?: string;
        state?: { metadata?: { answers?: string[][] } };
      }[];
    }[]
  >(`/session/${session.id}/message`);
  expect(
    history.flatMap((m) => m.parts).find((p) => p.tool === "question")?.state
      ?.metadata?.answers,
  ).toEqual([["Typed"], ["Tools", "Custom detail"]]);
  await tool(state, "question", { questions: [questions[0]] });
  await prompt(page, "Ask again, to reject");
  await expect(page.locator(".otk-question-dock")).toBeVisible();
  await expect(items).toHaveCount(0);
  await page.getByRole("button", { name: "Dismiss", exact: true })
    .click();
  await expect(page.locator(".otk-question-dock")).toHaveCount(0);
  await openLatestWork(page);
  await expandTool(page, "[data-tool=question][data-tool-status=denied]");
  await expect(page.locator("[data-tool-status=denied] .otk-questions dd"))
    .toHaveText("Dismissed");
  await expect(page.locator(".otk-prompt-actions")).not.toContainText(
    "esc again",
  );
  // A rejected tool can interrupt V2 without advancing its durable idle clock.
  // Join the actual native execution roster before checking its OTK projection.
  await expect.poll(async () => {
    const active = await state.native<Record<string, { type: string }>>(
      "/session/status",
    );
    return active[session.nativeID]?.type ?? "idle";
  }).toBe("idle");
  await sessionStatus(page, session.id, "idle");
});
