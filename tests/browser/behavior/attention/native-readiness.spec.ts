// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { questions, reply, seed, tool } from "../../pages/attention.ts";

test.use({ profile: "contract-attention-native" });

function nativeReadiness(
  state: TestState,
  frames: Awaited<ReturnType<typeof wire>>,
) {
  const control = (action: "disconnect" | "thaw") =>
    state.controller.call("scenario", { lease: state.lease.lease, action });
  return {
    async cutStream() {
      const from = frames.received.length;
      await control("disconnect");
      await expect.poll(() =>
        frames.received.slice(from).some((frame) =>
          frame.t === "harness" && frame.state === "reconnecting"
        )
      ).toBe(true);
    },
    thaw: () => control("thaw"),
    async parked(method: "permission.reply" | "question.reply") {
      const lastReply = () =>
        frames.sent.filter(({ frame }) =>
          frame.t === "request" && frame.method === method
        ).at(-1)?.frame;
      await expect.poll(() => lastReply()?.ref?.key).toBeTruthy();
      const sent = lastReply();
      await expect.poll(() =>
        frames.received.some((frame) =>
          frame.ref?.key === sent?.ref?.key && frame.t === "request.progress" &&
          (frame.progress as { code?: string } | undefined)?.code ===
            "backend-unavailable"
        )
      ).toBe(true);
      return sent;
    },
  };
}

test(
  "attention.human-permission-waits-for-readiness-and-parks-through-a-native-blip",
  {
    tag: ["@attention", "@transport", "@isolated"],
  },
  async ({ isolatedState: state, page }, info) => {
    const session = await seed(state, "Native readiness permission");
    const frames = await wire(page);
    await openSession(state, page, session.id);
    const native = nativeReadiness(state, frames);
    const posts = async () =>
      (await state.observe<{ permissionPosts: unknown[] }>()).permissionPosts;
    const ask = async (n: number) => {
      await tool(state, "bash", {
        command: `printf readiness-${n}`,
        description: `Native readiness ${n}`,
      });
      await state.controller.call("queueScript", {
        lease: state.lease.lease,
        chunks: [`Continued after permission ${n}.`],
      });
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: `Run readiness probe ${n}` }],
      });
      await expect.poll(async () =>
        (await state.native<{ sessionID: string }[]>("/permission")).some((
          row,
        ) => row.sessionID === session.nativeID)
      ).toBe(true);
    };
    const capture = async (name: string) =>
      info.attach(name, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    const dock = page.getByRole("region", { name: "Pending permission" });
    const once = dock.getByRole("button", { name: "Allow once", exact: true });
    const socket = frames.connections();
    try {
      await native.cutStream();
      await ask(1);
      await expect(dock).toHaveCount(0);
      expect(await posts()).toEqual([]);
      await capture("fresh-pending-before-native-ready");
      await native.thaw();
      await expect(dock).toBeVisible();
      await expect(once).toBeEnabled();
      await once.click();
      await reply(page, session.id, "Continued after permission 1.");

      await ask(2);
      await expect(once).toBeEnabled();
      const draft = dock.getByRole("textbox", {
        name: "Reason for rejecting (optional)",
      });
      await draft.fill("Keep this draft across the stream interruption.");
      const original = await dock.elementHandle();
      await capture("visible-before-native-blip");
      await native.cutStream();
      await expect(dock).toBeVisible();
      await expect(draft).toHaveValue(
        "Keep this draft across the stream interruption.",
      );
      expect(await original.evaluate((node) => node.isConnected)).toBe(true);
      await expect(once).toBeEnabled();
      await capture("same-enabled-dock-during-native-blip");
      await once.click();
      await native.parked("permission.reply");
      await expect(dock).toBeVisible();
      expect(await original.evaluate((node) => node.isConnected)).toBe(true);
      expect(await posts()).toHaveLength(1);
      expect(frames.connections()).toEqual(socket);
      await capture("parked-answer-before-native-ready");
      await native.thaw();
      await reply(page, session.id, "Continued after permission 2.");
      await expect(dock).toHaveCount(0);
      expect(await posts()).toHaveLength(2);
      expect(frames.connections()).toEqual(socket);
    } finally {
      await native.thaw();
    }
  },
);

test("attention.human-question-keeps-the-typed-answer-during-a-native-blip", {
  tag: ["@attention", "@transport", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await seed(state, "Native readiness question");
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const native = nativeReadiness(state, frames);
  const posts = async () =>
    (await state.observe<{ answerPosts: unknown[] }>()).answerPosts;
  const socket = frames.connections();
  await tool(state, "question", { questions: [questions[0]] });
  await state.queue(["Continued after the typed answer."]);
  await state.native(`/session/${session.id}/prompt_async`, "POST", {
    parts: [{
      type: "text",
      text: "Ask a question before the stream interruption.",
    }],
  });
  const dock = page.getByRole("region", { name: "Pending question" });
  await dock.getByRole("button", { name: /Type your own answer/ }).click();
  const text = "Keep this answer across the native interruption.";
  const draft = dock.locator("textarea[name=question-answer]");
  await draft.fill(text);
  const original = await dock.elementHandle();
  const send = dock.getByRole("button", { name: "Send answer", exact: true });
  try {
    await native.cutStream();
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue(text);
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    await expect(send).toBeEnabled();
    await info.attach("question-draft-during-native-blip", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await send.click();
    expect((await native.parked("question.reply"))?.params?.answers).toEqual([[
      text,
    ]]);
    expect(await posts()).toEqual([]);
    expect(frames.connections()).toEqual(socket);
    await native.thaw();
    await reply(page, session.id, "Continued after the typed answer.");
    await expect(dock).toHaveCount(0);
    const answers = await posts();
    expect(answers).toHaveLength(1);
    expect(JSON.stringify(answers[0])).toContain(text);
    expect(frames.connections()).toEqual(socket);
  } finally {
    await native.thaw();
  }
});
