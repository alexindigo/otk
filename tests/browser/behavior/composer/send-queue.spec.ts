// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, throughDuration, wire } from "../../fixtures/wire.ts";
import { tool } from "../../pages/attention.ts";
import {
  messages,
  prompt as input,
  readyChips,
  upload,
} from "../../pages/composer.ts";
import { sessionContext } from "../../pages/sessions.ts";
import {
  compactionBoundary,
  prompt,
  settledNativeReply,
} from "../../pages/transcript.ts";

test.use({ profile: "revert-native" });

const tags = { tag: ["@composer", "@messages", "@isolated"] };
const turn = "Finish the current job before working on the follow-ups.";
const reply = "The original job finished without interruption.";

async function providerRequests(state: TestState) {
  const { requests } = await state.observe<{ requests: unknown[] }>();
  return requests.map((request) => JSON.stringify(request)).filter((body) =>
    !body.includes("Generate a title for this conversation:")
  );
}

for (const surface of ["bubble", "menu"] as const) {
  test(
    `composer.recall-queued-prompt-${surface}`,
    tags,
    async ({ isolatedState: state, page }, info) => {
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: "Recall a follow-up",
      });
      const frames = await wire(page);
      await openSession(state, page, id);
      const held = await state.queue([reply], "held");
      await prompt(page, turn);
      await expect.poll(async () =>
        (await providerRequests(state)).some((body) => body.includes(turn))
      ).toBe(true);
      const status = page.locator(`[data-session="${id}"]`);
      await expect(status).toHaveAttribute("data-status", "busy");

      const text = "Review the deployment checklist next.";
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
        attachment = await readyChips(page).locator("img").getAttribute("src");
      }
      await prompt(page, text);
      const bubble = page.locator("[data-message][data-role=user]").filter({
        hasText: text,
      });
      await expect(bubble.getByText("Queued", { exact: true })).toBeVisible();
      await expect(bubble).toHaveCount(1);
      await expect(input(page)).toHaveValue("");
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
          ) => node.textContent === "Queued")!.getBoundingClientRect();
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
        for (
          const [theme, name] of [
            ["otk-dark", "dark"],
            ["otk-light", "linen"],
            ["otk-light-stone", "stone"],
          ]
        ) {
          await state.product("prefs.set", { key: "theme", value: theme });
          await expect(page.locator("html")).toHaveAttribute(
            "data-otk-theme",
            theme,
          );
          await page.evaluate(() => document.fonts.ready.then(() => true));
          await recall.hover();
          await expect(page.getByRole("tooltip").filter({ hasText: "Recall" }))
            .toBeVisible();
          await page.screenshot({
            path: info.outputPath(`queued-recall-${name}.png`),
            fullPage: true,
            animations: "disabled",
          });
        }
        await recall.click();
      }
      await expect(input(page)).toHaveValue(
        surface === "menu"
          ? `${text}\n\nAlso check the rollback instructions.`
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
      expect(frames.sent.some(({ frame }) => frame.method === "session.abort"))
        .toBe(false);
      await state.release(held.gate);
      await settledNativeReply(state, id, reply);
      await expect(status).toHaveAttribute("data-status", "idle");
      expect(
        (await messages(state, id)).filter(({ info }) => info.role === "user"),
      ).toHaveLength(1);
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
    async ({ isolatedState: state, page }) => {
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
      if (
        busy === "compaction" || state.controller.info!.version === "1.19.3"
      ) {
        await expect(page.getByRole("button", { name: "Steer", exact: true }))
          .toHaveCount(0);
      }

      const text = "Follow-up one: check the current build.";
      const next = "Follow-up two: review the release notes.";
      const second = await state.queue(["The build is checked."], "held");
      await state.queue(["The release notes are reviewed."]);
      const bubble = (text: string) =>
        page.locator("[data-message][data-role=user]").filter({
          hasText: text,
        });
      const queued = (text: string) =>
        bubble(text).getByText("Queued", { exact: true });
      await prompt(page, text);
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
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Reload a conversation with a queued prompt",
    });
    const frames = await wire(page);
    await openSession(state, page, id);
    const held = await state.queue([reply], "held");
    await prompt(page, turn);
    const status = page.locator(`[data-session="${id}"]`);
    await expect(status).toHaveAttribute("data-status", "busy");
    const text = "The queued prompt survives reload";
    await prompt(page, text);
    const row = page.locator("[data-message][data-role=user]").filter({
      hasText: text,
    });
    const recall = row.getByRole("button", { name: "Recall", exact: true });
    await expect(recall).toBeVisible();
    const messageID = await row.getAttribute("data-message");
    const attempts = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.prompt" &&
        frame.params?.messageID === messageID
      ).length;
    const originalAttempts = attempts();
    await page.reload();
    await expect(row).toHaveAttribute("data-message", messageID!);
    await expect(recall).toBeVisible();
    await input(page).fill("Draft typed after reload");
    await recall.click();
    await expect(input(page)).toHaveValue(
      `${text}\n\nDraft typed after reload`,
    );
    await expect(status).toHaveAttribute("data-status", "busy");
    await state.release(held.gate);
    await settledNativeReply(state, id, reply);
    expect(attempts()).toBe(originalAttempts);
    expect(JSON.stringify(await messages(state, id))).not.toContain(text);
  },
);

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
        .getByText("Queued", { exact: true });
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
    await queue(["Plan queue item finished."]);
    await prompt(page, next);
    await expect(queued(next)).toBeVisible();
    await pick("plan");
    await prompt(page, changed);
    await expect(queued(changed)).toBeVisible();
    if (v2) expect((await native()).agent).toBe("build");
    const changes = () =>
      frames.sent.filter(({ frame }) =>
        frame.method === "session.prompt" && frame.params?.agent === "plan"
      );
    expect(changes()).toHaveLength(0);
    await state.release(held.gate);
    await expect(queued(next)).toHaveCount(0);
    await expect(queued(changed)).toBeVisible();
    if (v2) expect((await native()).agent).toBe("build");
    expect(changes()).toHaveLength(0);
    await state.release(first.gate);
    await settledNativeReply(state, id, "Plan queue item finished.");
    if (v2) expect((await native()).agent).toBe("plan");
    expect(changes()).toHaveLength(1);
  });
});

test("composer.explicit-steer-enters-next-step-after-held-tool", tags, async ({
  isolatedState: state,
  page,
}) => {
  const v2 = state.controller.info!.version === "2.2.6";
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Steer through a held tool continuation",
  });
  const frames = await wire(page);
  await openSession(state, page, id);
  await tool(state, "task", {
    subagent_type: "general",
    description: "Held helper",
    prompt: "Wait for the controlled helper reply",
  });
  const held = await state.queue(["The helper is finished."], "held");
  await prompt(page, turn);
  await expect.poll(async () =>
    (await providerRequests(state)).some((body) =>
      body.includes("Wait for the controlled helper reply")
    )
  ).toBe(true);
  const next = "Steer the next model step to summarize the helper.";
  await input(page).fill(next);
  await state.queue(["Steer reached the next step."]);
  if (!v2) {
    await expect(page.getByRole("button", { name: "Steer", exact: true }))
      .toHaveCount(0);
    await state.release(held.gate);
    await settledNativeReply(state, id, "Steer reached the next step.");
    await expect(input(page)).toHaveValue(next);
    expect(frames.sent.filter(({ frame }) => frame.method === "session.prompt"))
      .toHaveLength(1);
    return;
  }
  await page.getByRole("button", { name: "Steer", exact: true }).click();
  const row = page.locator("[data-role=user]").filter({ hasText: next });
  await expect(row.getByText("Steering", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Recall", exact: true }))
    .toHaveCount(0);
  expect((await providerRequests(state)).some((body) => body.includes(next)))
    .toBe(false);
  expect(frames.sent.filter(({ frame }) =>
    frame.method === "session.prompt" &&
    frame.params?.delivery === "steer"
  )).toHaveLength(1);
  expect(frames.sent.some(({ frame }) => frame.method === "session.abort"))
    .toBe(false);
  await state.release(held.gate);
  await settledNativeReply(state, id, "Steer reached the next step.");
  expect((await providerRequests(state)).some((body) => body.includes(next)))
    .toBe(true);
});

for (const late of [false, true]) {
  test(
    late
      ? "composer.late-send-observation-retires-failure"
      : "composer.send-loss-reported-once",
    tags,
    async ({ isolatedState: state, page }) => {
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: "Observe the original send",
      });
      const frames = await wire(
        page,
        (frame) =>
          !late && frame.method === "session.prompt"
            ? {
              ...frame,
              params: {
                ...frame.params,
                messageID: "msg_0123456789abcdefghijkl",
              },
            }
            : frame,
      );
      await openSession(state, page, id);
      const text = "Confirm this exact send identity.";
      const answer = "I received the prompt.";
      await state.queue([answer]);
      const hold = (frame: { t: string }, request?: { method?: string }) =>
        frame.t === "content" || frame.t === "load.chunk" ||
        frame.t === "request.result" &&
          [
            "session.prompt",
            "session.messages",
            "messages.list",
            "history.messages",
          ].includes(request?.method ?? "");
      frames.hold(hold);
      await prompt(page, text);
      await settledNativeReply(state, id, answer);
      const request = frames.sent.find(({ frame }) =>
        frame.method === "session.prompt"
      )?.frame;
      const sawNativeEffect = () =>
        frames.received.filter((frame) => frame.ref?.key === request?.ref?.key);
      await expect.poll(() => sawNativeEffect().map((frame) => frame.progress))
        .toContainEqual(expect.objectContaining({ code: "prompt-attempted" }));
      const notice = page.locator(".otk-toast").getByText(
        "Checking whether sending prompt finished",
        { exact: true },
      );
      const check = page.getByRole("button", {
        name: "Check send",
        exact: true,
      });
      await expect(notice).toHaveCount(1, { timeout: 20_000 });
      await expect(check).toHaveCount(1);
      if (late) {
        // Keep the transport result held. Native content alone must retire the notice.
        const results = frames.held.filter(({ frame, request }) =>
          frame.t === "request.result" && request?.method === "session.prompt"
        );
        for (const result of results) {
          frames.held.splice(frames.held.indexOf(result), 1);
        }
        frames.release();
        frames.hold((frame, request) =>
          frame.t === "request.result" && request?.method === "session.prompt"
        );
        await expect(notice).toHaveCount(0);
        await expect(check).toHaveCount(0);
        expect(results.length).toBeGreaterThan(0);
        for (const result of results) result.deliver();
      } else {
        await check.click();
        await expect(notice).toHaveCount(1);
      }
      expect(
        frames.sent.filter(({ frame }) => frame.method === "session.prompt"),
      ).toHaveLength(1);
      frames.release();
    },
  );
}
