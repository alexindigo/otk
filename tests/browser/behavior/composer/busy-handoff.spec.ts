// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4 (2.275) and the user's requirement: a message sent while a reply
// runs is taken at once and queued on the server. OTK's ledger admits it (a
// receipt, the composer clears, the bubble names its wait) whatever native is
// doing; it stays queued through permissions, reload and reconnect; native
// receives it exactly once at the earliest allowed point (its own inbox when
// the selection is unchanged, otherwise the turn boundary); and no failure is
// ever shown.
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { messages } from "../../pages/composer.ts";
import { prompt as sendText, seed, tool } from "../../pages/attention.ts";
import { prompt as composer } from "../../pages/composer.ts";
import { send as composerSend } from "../../pages/primary-action.ts";
import { expectPrompt } from "../../support/prompt.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import type { Page } from "@playwright/test";

const followUp = "Follow up once the reply has finished.";
const v1Wait =
  "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.";

type Frames = Awaited<ReturnType<typeof wire>>;

async function pickModel(page: Page, name: string) {
  await composer(page).focus();
  await page.keyboard.press("Control+'");
  const search = page.locator(".otk-model-picker input");
  await search.pressSequentially(name);
  await expect(page.locator(".otk-model-picker .otk-picker-option").first())
    .toBeVisible();
  await search.press("Enter");
  await expect(page.locator(".otk-composer-model-name:not([inert] *)"))
    .toHaveText(name);
}

async function pickVariant(page: Page, key: string) {
  await page.locator(".otk-variant-picker > button").click();
  await page.locator(
    `.otk-variant-picker [data-picker-key=${
      JSON.stringify(key)
    }] .otk-picker-option`,
  ).click();
  await expect(composer(page)).toBeFocused();
}

async function allow(page: Page) {
  const dock = page.locator(".otk-permission-dock");
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(dock).toHaveCount(0);
}

const enqueued = (frames: Frames) =>
  frames.sent.find(({ frame }) =>
    frame.method === "session.outbox.enqueue" &&
    JSON.stringify(frame.params).includes(followUp)
  )?.frame;

/** Send while a reply runs: the server ledger admits it at once. */
async function sendQueued(page: Page, frames: Frames) {
  await composer(page).fill(followUp);
  await composerSend(page).click();
  await expect.poll(() => enqueued(frames)).toBeTruthy();
  const key = enqueued(frames)!.ref!.key;
  await expect.poll(
    () =>
      frames.received.find((frame) =>
        frame.t === "request.result" && frame.ref?.key === key
      )?.outcome,
  ).toMatchObject({ ok: true });
  await expectPrompt(composer(page), "");
  const bubble = page.locator("[data-role=user]").filter({ hasText: followUp });
  await expect(bubble).toHaveCount(1);
  await expect(bubble.locator(".otk-send-meta")).not.toHaveText("");
  return bubble;
}

/** Reload and reconnect: it stays queued on the server, still one bubble. */
async function survives(page: Page, wait: string | RegExp) {
  const bubble = () =>
    page.locator("[data-role=user]").filter({ hasText: followUp });
  await page.reload();
  await expect(bubble()).toHaveCount(1);
  await expect(bubble().locator(".otk-send-meta")).toHaveText(wait);
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  await expect(bubble()).toHaveCount(1);
  await expect(bubble().locator(".otk-send-meta")).toHaveText(wait, {
    timeout: 30_000,
  });
}

async function noFailure(page: Page, frames: Frames) {
  await expect(page.getByText("Sending prompt failed")).toHaveCount(0);
  await expect(page.locator(".otk-toast").filter({ hasText: /fail/i }))
    .toHaveCount(0);
  expect(JSON.stringify(frames.received)).not.toContain('"session.busy"');
}

/** Native received the exact ledger identity once. */
async function deliveredOnce(state: TestState, sessionID: string, id: string) {
  const users = (await messages(state, sessionID)).filter((row) =>
    row.info.role === "user" && JSON.stringify(row).includes(followUp)
  );
  expect(users.map((row) => row.info.id)).toEqual([id]);
  return users[0];
}

test.describe("default provider", () => {
  test.use({ profile: "isolated" });

  test(
    "composer.busy-handoff-changed-selection-queues-on-the-server-until-the-turn-boundary",
    {
      tag: ["@composer", "@attention", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      const isV2 = state.controller.info!.version.startsWith("2.");
      const session = await seed(state, "Busy handoff");
      const frames = await wire(page);
      await openSession(state, page, session.id);
      // The reply starts behind a held gate, asks two permissions, then
      // streams behind another held gate: native work runs throughout. The
      // first step is held from its start: opencode 1.x acts on a streamed
      // tool call at once, so a held finish alone would let its permission
      // replace the composer while the model is picked.
      const first = await state.controller.call<{ gate: string }>(
        "queueScript",
        {
          lease: state.lease.lease,
          chunks: [],
          tool: {
            name: "bash",
            input: { command: "echo first", description: "first permission" },
          },
          gate: "held-start",
        },
      );
      await tool(state, "bash", {
        command: "echo second",
        description: "second permission",
      });
      const held = await state.queue(["The long reply ", "finished."], "held");
      await state.queue(["The follow-up ran."]);
      await sendText(page, "Start the long reply");
      // A real selection change on opencode 2.x; opencode 1.x has no queue.
      await pickModel(page, "gpt-scripted");
      const bubble = await sendQueued(page, frames);
      await state.release(first.gate);
      await expect(page.locator(".otk-permission-command")).toHaveText(
        "echo first",
      );
      await allow(page);
      await expect(page.locator(".otk-permission-command")).toHaveText(
        "echo second",
      );
      await allow(page);
      const waiting = isV2
        ? "Waiting for a turn boundary to switch model or agent"
        : v1Wait;
      await expect(bubble.locator(".otk-send-meta")).toHaveText(waiting);
      await survives(page, waiting);
      await noFailure(page, frames);
      // Nothing reached native before the turn boundary.
      expect(JSON.stringify(await messages(state, session.id))).not.toContain(
        followUp,
      );
      await state.release(held.gate);
      await expect(
        page.locator("[data-role=assistant] .otk-text").filter({
          hasText: "The follow-up ran.",
        }),
      ).toBeVisible({ timeout: 60_000 });
      await deliveredOnce(
        state,
        session.id,
        enqueued(frames)!.params!.messageID as string,
      );
      await expect(bubble.locator(".otk-send-meta")).toHaveCount(0);
      await noFailure(page, frames);
    },
  );

  test(
    "composer.busy-handoff-unchanged-selection-queues-on-the-server-then-natively",
    {
      tag: ["@composer", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      const isV2 = state.controller.info!.version.startsWith("2.");
      const session = await seed(state, "Unchanged selection queues");
      const frames = await wire(page);
      await openSession(state, page, session.id);
      const held = await state.queue(["The long reply ", "finished."], "held");
      await state.queue(["The follow-up ran."]);
      await sendText(page, "Start the long reply");
      await sendQueued(page, frames);
      // The earliest allowed point: native's own inbox at once on opencode
      // 2.x; opencode 1.x has no queue, so OTK holds it until the reply ends.
      const waiting = isV2 ? /^Waiting in opencode's queue/ : v1Wait;
      const bubble = page.locator("[data-role=user]").filter({
        hasText: followUp,
      });
      await expect(bubble.locator(".otk-send-meta")).toHaveText(waiting);
      if (isV2) {
        await expect.poll(async () =>
          JSON.stringify(
            await state.native(`/session/${session.id}/inbox`),
          ).includes(followUp)
        ).toBe(true);
      }
      await survives(page, waiting);
      await noFailure(page, frames);
      await state.release(held.gate);
      await expect(
        page.locator("[data-role=assistant] .otk-text").filter({
          hasText: "The follow-up ran.",
        }),
      ).toBeVisible({ timeout: 60_000 });
      await deliveredOnce(
        state,
        session.id,
        enqueued(frames)!.params!.messageID as string,
      );
      await noFailure(page, frames);
    },
  );
});

// The claude-agent path (2.275 witness at 19:29): a provider whose model has
// variants. The session applies `low`, not its agent's default `high`. A Send
// that omits the effort is no change: it queues natively at once and native
// keeps `low`; it is never reset to the default.
test.describe("provider with variants", () => {
  test.use({ profile: "composer-applied" });

  test("composer.busy-handoff-omitted-effort-keeps-the-applied-variant", {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const isV2 = state.controller.info!.version.startsWith("2.");
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Omitted effort",
    });
    // As the 19:29 payload: the same agent and model, no variant and no
    // edit, so the effort was not chosen at all.
    const frames = await wire(page, (frame: Frame) => {
      if (
        frame.t !== "request" || frame.method !== "session.outbox.enqueue" ||
        !JSON.stringify(frame.params).includes(followUp)
      ) return frame;
      const { variant: _, selectionEdits: __, ...params } = frame.params!;
      return { ...frame, params };
    });
    await openSession(state, page, session.id);
    const script = (chunks: string[], gate?: "held") =>
      state.controller.call<{ gate: string }>("queueScript", {
        lease: state.lease.lease,
        target: "selected",
        chunks,
        ...(gate ? { gate } : {}),
      });
    const held = await script(["The long reply ", "finished."], "held");
    await script(["The follow-up ran."]);
    await pickVariant(page, "low");
    await sendText(page, "Start the long reply");
    await sendQueued(page, frames);
    const waiting = isV2 ? /^Waiting in opencode's queue/ : v1Wait;
    const bubble = page.locator("[data-role=user]").filter({
      hasText: followUp,
    });
    await expect(bubble.locator(".otk-send-meta")).toHaveText(waiting);
    await survives(page, waiting);
    await noFailure(page, frames);
    await state.release(held.gate);
    await expect(
      page.locator("[data-role=assistant] .otk-text").filter({
        hasText: "The follow-up ran.",
      }),
    ).toBeVisible({ timeout: 60_000 });
    const user = await deliveredOnce(
      state,
      session.id,
      enqueued(frames)!.params!.messageID as string,
    );
    // Native kept the applied effort: nothing reset it.
    if (isV2) {
      expect(
        (user.info as { model?: { variant?: string } }).model?.variant,
      ).toBe("low");
    }
    await noFailure(page, frames);
  });
});
