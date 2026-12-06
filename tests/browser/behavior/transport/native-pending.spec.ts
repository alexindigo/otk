// SPDX-License-Identifier: LGPL-3.0-only
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { send as composerSend } from "../../pages/primary-action.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, throughDuration, wire } from "../../fixtures/wire.ts";
import { revealAcquired, revealTool } from "../../pages/transcript.ts";

test.describe("native page", () => {
  test.use({ profile: "transport-page" });
  test("transport.forty-second-page", {
    tag: ["@transport", "@duration", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    test.setTimeout(120_000);
    const controller = state.controller;
    const stack = controller.info!;
    if (stack.version.startsWith("1.")) {
      const log = await readFile(join(controller.root, "native-startup.jsonl"));
      const records = log.toString().trim().split("\n").map((row) =>
        JSON.parse(row)
      );
      const lease = records.filter((row) => row.directory === state.directory);
      await info.attach("held-page-native-startup", {
        body: JSON.stringify({ directory: state.directory, records }),
        contentType: "application/json",
      });
      expect(lease).toContainEqual(expect.objectContaining({
        phase: "tools",
        status: "ok",
      }));
      expect(records).toContainEqual(expect.objectContaining({
        directory: join(stack.root, "project"),
        phase: "location",
        status: "ok",
      }));
      expect(lease, "held-page lease must not prewarm its native location")
        .not.toContainEqual(expect.objectContaining({ phase: "location" }));
    }
    const session = await state.native<{ id: string; nativeID: string }>(
      "/session",
      "POST",
      {
        title: "Forty-second page",
        messages: [{
          parts: [{ type: "text", text: "Seed before the held native page" }],
        }],
      },
    );
    const frames = await wire(page);
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
      sessionID: session.nativeID,
    });
    await page.goto(`${state.url}/#/local/${session.id}`);
    await expect.poll(async () =>
      (await state.observe<{ transport: { entered: boolean } }>()).transport
        .entered
    ).toBe(true);
    const observations: unknown[] = [];
    const start = performance.now();
    const inspect = async () => {
      await expect(
        page.getByRole("region", { name: "Transcript", exact: true }),
      ).toHaveAttribute("aria-busy", "true");
      await expect(
        page.locator('.otk-pane-hero[data-signal="loading"]')
          .getByRole("status"),
      ).toContainText("Loading messages");
      await expect(
        page.locator("[role=alert],.otk-error").filter({
          hasText: /timed out|timeout|operation was aborted|could not load/i,
        }),
      ).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText("protocol mismatch");
      observations.push({ elapsed: performance.now() - start, loading: true });
    };
    await throughDuration(16_000, inspect);
    await state.queue(["Held page event reply"]);
    await state.native(`/session/${session.id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: "Event arrived during the held page" }],
    });
    await expect.poll(() =>
      frames.received.some((frame) =>
        frame.t === "content" && frame.sessionID === session.id
      )
    ).toBe(true);
    await throughDuration(
      Math.max(0, 40_000 - (performance.now() - start)),
      inspect,
    );
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
    });
    await expect(page.locator(".otk-messages")).toContainText(
      "Event arrived during the held page",
    );
    await expect(page.locator('.otk-messages [data-role="user"]')).toHaveCount(
      2,
    );
    await info.attach("held-page-authority", {
      body: JSON.stringify({
        observation: await state.observe(),
        requests: frames.sent.filter(({ frame }) =>
          frame.method === "session.messages"
        ),
        received: frames.received.filter((frame) =>
          [
            "transcript.invalidated",
            "content",
            "load.chunk",
            "request.result",
            "request.rejected",
          ]
            .includes(frame.t)
        ),
      }),
      contentType: "application/json",
    });
    expect(
      (await state.observe<{ transport: { reads: number } }>()).transport.reads,
    ).toBe(1);
    expect(performance.now() - start).toBeGreaterThanOrEqual(40_000);
    await info.attach("elapsed-page-contract", {
      body: JSON.stringify({
        observations,
        elapsed: performance.now() - start,
        sessionID: session.id,
      }),
      contentType: "application/json",
    });
  });
});

test.describe("native shell", () => {
  test.use({ profile: "transport-shell" });
  test("transport.native-shell-receipt", {
    tag: ["@transport", "@isolated", "@composer"],
  }, async ({ isolatedState: state, page }, info) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Reattached native command",
    });
    const frames = await wire(page);
    await openSession(state, page, session.id);
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
    });
    const input = promptBox(page);
    await input.press("!");
    await input.fill("printf request-native-once");
    await input.press("Enter");
    await expect.poll(async () =>
      (await state.observe<{ transport: { entered: boolean } }>()).transport
        .entered
    ).toBe(true);
    // D74: V2's background shell stays in the transcript; V1's bash is Work.
    const v2 = state.controller.info!.version.startsWith("2.");
    const shell = v2
      ? '[data-native-record="opencode-v2/shell"]'
      : "[data-tool=bash]";
    if (v2) await revealAcquired(page, shell);
    else await revealTool(page, shell);
    await expect(page.locator(shell)).toContainText(
      "request-native-once",
    );
    // Prompt-ledger plan, addendum 1: the shell command is a ledger record
    // the server hands over. On 2.x the composer shows it running from that
    // record; opencode 1.x reports its launch at once and shows the run
    // only when native has it.
    if (v2) {
      await expect(composerSend(page)).toHaveAccessibleName("Stop");
      await expect(composerSend(page)).toHaveAccessibleDescription(
        /Running command/,
      );
    }
    await input.fill("New draft survives the old receipt");
    const welcomes = () =>
      frames.received.filter((frame) => frame.t === "welcome").length;
    const before = welcomes();
    frames.close();
    await expect.poll(welcomes).toBeGreaterThan(before);
    await expectPrompt(input, "New draft survives the old receipt");
    await expect(page.locator(".otk-composer-dock [role=alert]"))
      .toHaveCount(0);
    // OTK holds no request for it, so nothing blocks the next Send; the
    // reconnect never repeats the native effect.
    expect(
      (await state.observe<{ transport: { effects: number } }>()).transport
        .effects,
    ).toBe(1);
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
    });
    try {
      await expect(composerSend(page)).toBeEnabled();
    } finally {
      await info.attach("shell-wire", {
        body: JSON.stringify({ sent: frames.sent, received: frames.received }),
        contentType: "application/json",
      });
    }
    await expectPrompt(input, "New draft survives the old receipt");
    expect(
      (await state.observe<{ transport: { effects: number } }>()).transport
        .effects,
    ).toBe(1);
  });
});
