// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { questions, reply, seed, tool } from "../../pages/attention.ts";

test.use({ profile: "contract-attention-restart" });

type Receipt = {
  intent_key: string;
  client_id: string;
  window_id: string;
  scope_session: string;
  scope_resource: string;
  scope_instance: string;
  state: string;
  dispatched_at: number | null;
  receipt_kind: string;
  receipt_json: string;
};
interface Evidence {
  files: Record<string, string | null>;
  replyBoundary?: string;
  replyReceipts: Receipt[];
  replyTraffic: {
    method: string;
    path: string;
    body: unknown;
    nativeStatus?: number;
  }[];
}

for (
  const scenario of [
    { mode: "pending", kind: "permission" },
    { mode: "pending", kind: "permission-reject" },
    { mode: "pending", kind: "answer" },
    { mode: "parked", kind: "answer" },
    { mode: "pending", kind: "reject" },
    { mode: "committed", kind: "permission" },
    { mode: "abort", kind: "answer" },
  ] as const
) {
  test(`attention.reply-restart-${scenario.kind}-${scenario.mode}`, {
    tag: ["@attention", "@transport", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await seed(
      state,
      `Restart ${scenario.kind} ${scenario.mode}`,
    );
    const frames = await wire(page);
    await openSession(state, page, session.id);
    const end = "Continued after the native reply exactly once.";
    const answer = "Keep the captured answer across restart.";
    const rejectPermission = scenario.kind === "permission-reject";
    const permission = scenario.kind === "permission" || rejectPermission;
    const rejecting = scenario.kind === "reject";
    const parked = scenario.mode === "parked";
    const resumedPending = scenario.mode === "pending" || parked;
    const method = permission
      ? "permission.reply"
      : rejecting
      ? "question.reject"
      : "question.reply";
    const file = "reply-restart-effect.txt";
    const sourceLess = scenario.mode === "abort" &&
      info.project.name.startsWith("oc-2.");
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
      sessionID: session.nativeID,
      target: `reply-restart-${scenario.mode}`,
    });
    if (!sourceLess) {
      await tool(
        state,
        permission ? "bash" : "question",
        permission
          ? {
            command: `printf x >> ${file}`,
            description: "Append the restart witness",
          }
          : { questions: [questions[0]] },
      );
    }
    if (scenario.mode !== "abort" && !rejecting) await state.queue([end]);
    if (!sourceLess) {
      await state.native(`/session/${session.id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "Run the input reply restart probe." }],
      });
    }

    const dock = page.getByRole("region", {
      name: permission ? "Pending permission" : "Pending question",
    });
    if (rejectPermission) {
      await dock.getByRole("button", { name: "Reject", exact: true }).click();
      await dock.getByRole("textbox", { name: "Optional rejection message" })
        .fill(answer, { timeout: 5000 });
    }
    if (!permission && !rejecting) {
      await dock.getByRole("button", { name: /Type your own answer/ }).click();
      await dock.locator("textarea[name=question-answer]").fill(answer);
    }
    const button = dock.getByRole("button", {
      name: rejectPermission
        ? "Reject request"
        : permission
        ? "Allow once"
        : rejecting
        ? "Dismiss"
        : "Send answer",
      exact: true,
    });
    await expect(button).toBeEnabled();
    if (parked) {
      const from = frames.received.length;
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "disconnect",
      });
      await expect.poll(() =>
        frames.received.slice(from).some((f) =>
          f.t === "harness" && f.state === "reconnecting"
        )
      ).toBe(true);
    }
    await button.click();
    const observe = () => state.observe<Evidence>();
    if (parked) {
      await expect.poll(() =>
        frames.received.some((f) =>
          f.t === "request.progress" &&
          (f.progress as { code?: string } | undefined)?.code ===
            "backend-unavailable" &&
          f.ref?.key ===
            frames.sent.find(({ frame }) => frame.method === method)?.frame.ref
              ?.key
        )
      ).toBe(true);
    } else {
      await expect.poll(async () => (await observe()).replyBoundary).toBe(
        scenario.mode === "committed" ? "before-ack" : "before-native",
      );
    }
    const before = await observe();
    expect(before.replyTraffic).toHaveLength(parked ? 0 : 1);
    const [custody] = before.replyReceipts;
    const sent = frames.sent.find(({ frame }) =>
      frame.t === "request" && frame.method === method
    )?.frame;
    expect(sent?.ref?.key).toBeTruthy();
    expect(custody.intent_key).toBe(sent?.ref?.key);
    expect(custody.scope_session).toBe(session.id);
    expect(custody.scope_instance).toBeTruthy();
    expect(custody.receipt_kind).toBe("pending-reply-custody");
    if (parked) expect(custody.dispatched_at).toBeNull();
    else expect(custody.dispatched_at).not.toBeNull();
    const witness = JSON.parse(custody.receipt_json);
    expect(witness.identity.requestID).toBe(custody.scope_resource);
    if (sourceLess) expect(witness.identity.tool).toBeUndefined();
    else {
      expect(witness.identity.tool?.messageID).toBeTruthy();
      expect(witness.identity.tool?.callID).toBeTruthy();
    }
    if (!permission && !rejecting) expect(witness.answers).toEqual([[answer]]);
    if (rejectPermission) {
      expect(witness).toMatchObject({ reply: "reject", message: answer });
    }
    const received = (type: string) =>
      frames.received.filter((frame) =>
        frame.t === type && frame.ref?.key === custody.intent_key
      );
    expect(received("request.accepted")).not.toHaveLength(0);
    expect(received("request.result")).toHaveLength(0);
    if (scenario.mode === "committed") {
      expect(before.replyTraffic[0].nativeStatus).toBeGreaterThanOrEqual(200);
      // Do not race the native tool settlement after the held HTTP response.
      if (!rejecting) await reply(page, session.id, end);
    } else {
      expect(before.replyTraffic[0]?.nativeStatus).toBeUndefined();
    }
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    if (parked && !info.project.name.startsWith("oc-2.")) {
      expect(received("request.result")).toHaveLength(0);
      expect((await observe()).replyTraffic).toHaveLength(0);
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "thaw",
      });
    }
    await expect.poll(() => received("request.result").length).toBe(1);
    await expect(dock).toHaveCount(0);
    const result = received("request.result")[0].outcome as {
      ok: boolean;
      result: unknown;
    };
    const absentCopy =
      "This request ended before your answer reached the agent.";
    if (resumedPending) {
      expect(result).toMatchObject({ ok: true, result: null });
      if (!rejecting) await reply(page, session.id, end);
      await expect(page.getByText(absentCopy, { exact: true })).toHaveCount(0);
    } else if (scenario.mode === "committed") {
      expect(result).toMatchObject({
        ok: true,
        result: {
          state: "resolved-absent",
          transcript: { ...witness.identity.tool, outcome: "completed" },
        },
      });
      await reply(page, session.id, end);
      await expect(page.getByText(absentCopy, { exact: true })).toHaveCount(0);
    } else {
      expect(result).toMatchObject({
        ok: true,
        result: { state: "resolved-absent" },
      });
      expect(result.result).not.toHaveProperty("transcript");
      const resolved = page.getByRole("region", { name: "Resolved request" });
      await expect(resolved.getByText(absentCopy, { exact: true }))
        .toBeVisible();
      await expect(resolved.getByText(answer, { exact: true })).toBeVisible();
      await expect(resolved.getByRole("button", { name: "Send answer" }))
        .toHaveCount(0);
    }
    const after = await observe();
    if (permission) {
      expect(after.files[file]).toBe(rejectPermission ? null : "x");
    }
    expect(after.replyReceipts).toHaveLength(1);
    const [settled] = after.replyReceipts;
    expect({
      key: settled.intent_key,
      client: settled.client_id,
      window: settled.window_id,
    }).toEqual({
      key: custody.intent_key,
      client: custody.client_id,
      window: custody.window_id,
    });
    expect(settled.state).toBe("succeeded");
    expect(settled.receipt_kind).toBe(
      resumedPending
        ? permission
          ? "permission-replied"
          : rejecting
          ? "question-rejected"
          : "question-replied"
        : "pending-reply-absent",
    );
    expect(settled.receipt_json).not.toContain(answer);
    expect(after.replyTraffic).toHaveLength(
      scenario.mode === "pending" ? 2 : 1,
    );
    expect(
      after.replyTraffic.filter(({ nativeStatus }) =>
        nativeStatus !== undefined && nativeStatus >= 200 && nativeStatus < 300
      ),
    ).toHaveLength(scenario.mode === "abort" ? 0 : 1);
    if (scenario.mode === "pending") {
      expect(after.replyTraffic[1].body).toEqual(before.replyTraffic[0].body);
      expect(after.replyTraffic[1].path).toBe(before.replyTraffic[0].path);
      expect(after.replyTraffic[1].method).toBe(before.replyTraffic[0].method);
    }
    expect(
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === method
      ),
    ).toHaveLength(1);
    await info.attach("reply-restart-proof", {
      body: JSON.stringify({ before, after, result }),
      contentType: "application/json",
    });
    await info.attach("reply-restart-paint", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });
}
