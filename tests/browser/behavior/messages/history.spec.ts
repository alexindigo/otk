// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession } from "../../fixtures/wire.ts";
import { randomUUID } from "node:crypto";
import type { Json } from "../../../support/fixture-control.ts";
import { readFile } from "node:fs/promises";
import { wire } from "../../fixtures/wire.ts";
import {
  prompt,
  revealTool,
  sessionStatus,
  toolScript,
} from "../../pages/transcript.ts";
import { isolatedTest } from "../../fixtures/isolated.ts";

test(
  "messages.history-chips-compaction",
  { tag: ["@messages"] },
  async ({ state, page }) => {
    const v2 = state.controller.info!.version.startsWith("2.");
    const session = await state.native<{ id: string; nativeID: string }>(
      "/session",
      "POST",
      {
        title: "History details",
        ...(v2
          ? {
            messages: [{
              type: "user",
              text: "Historical parts",
              files: [{
                name: "fixture.txt",
                mime: "text/plain",
                data: "Zml4dHVyZQ==",
                source: { type: "uri", uri: "file:///fixture.txt" },
              }],
              agents: [{ name: "general" }],
            }, {
              type: "compaction",
              status: "completed",
              reason: "manual",
              summary: "",
            }],
          }
          : {}),
      },
    );
    if (!v2) {
      const message = await state.native<{ info: { id: string } }>(
        `/session/${session.id}/message`,
        "POST",
        {
          noReply: true,
          parts: [{ type: "text", text: "Historical parts" }],
        },
      );
      const parts: Record<string, Json>[] = [
        {
          type: "file",
          mime: "text/plain",
          filename: "fixture.txt",
          url: "file:///fixture.txt",
        },
        { type: "agent", name: "general" },
        { type: "compaction", auto: false },
      ];
      for (const value of parts) {
        const id = "prt_" + randomUUID().replaceAll("-", "");
        await state.native(
          `/session/${session.id}/message/${message.info.id}/part/${id}`,
          "PATCH",
          {
            id,
            sessionID: session.nativeID,
            messageID: message.info.id,
            ...value,
          },
        );
      }
    }
    await openSession(state, page, session.id);
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    await expect(transcript).toContainText("File: fixture.txt");
    await expect(transcript).toContainText("Agent: general");
    // V1 owns its compaction marker as a boundary record (NT4); V2 keeps the
    // typed divider. Either way it is visible and never inside the prompt bubble.
    const compaction = v2
      ? '[data-native-record="opencode-v2/compaction"]'
      : '[data-native-record="opencode-v1/compaction"]';
    await expect(transcript.locator(compaction)).toBeVisible();
    await expect(transcript.locator(compaction)).toContainText(
      v2 ? /compact/i : "Compacting context",
    );
    await expect(transcript.locator(`.otk-user-bubble ${compaction}`))
      .toHaveCount(0);
    // Native PATCH part IDs are random. A marker may split this one message into
    // several bubbles; select the owner of the original bytes, never the first.
    await expect(
      transcript.locator(".otk-user-bubble").filter({
        hasText: "Historical parts",
      }),
    ).toHaveCount(1);
  },
);

test("messages.revert-files-counted-strip-reload", {
  tag: ["@messages", "@revert"],
}, async ({ state, page }) => {
  await state.controller.call("writeProjectFiles", {
    lease: state.lease.lease,
    files: { "revert.txt": "before\n" },
  });
  const v2 = state.controller.info!.version.startsWith("2."),
    controls = ["agent-switched", "model-switched"].map((type) => ({
      id: "msg_" + randomUUID().replaceAll("-", ""),
      type,
      ...(type === "agent-switched"
        ? { agent: "build" }
        : { model: { providerID: "fake", id: "scripted" } }),
    }));
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Revert rendering",
    // The contract preserves two pre-prompt native controls. Seed those exact
    // records instead of assuming Send must switch already-applied defaults.
    ...(v2 ? { messages: controls } : {}),
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  await toolScript(state, "edit", {
    filePath: state.directory + "/revert.txt",
    oldString: "before",
    newString: "after",
  }, "Finished edit.");
  await prompt(page, "Run edit");
  await revealTool(page, "[data-tool=edit][data-tool-status=completed]");
  await expect(page.locator("[data-tool=edit][data-tool-status=completed]"))
    .toHaveCount(1);
  await sessionStatus(page, session.id, "idle");
  expect(await readFile(state.directory + "/revert.txt", "utf8")).toBe(
    "after\n",
  );
  const raw = await state.native<{ info: { id: string; role: string } }[]>(
    `/session/${session.id}/message`,
  );
  const user = raw.find((message) => message.info.role === "user")!.info.id;
  await state.product(
    state.controller.info!.version.startsWith("2.")
      ? "session.revertCode"
      : "session.revert",
    {
      sessionID: session.id,
      messageID: user,
    },
  );
  await expect.poll(() =>
    frames.received.some((frame) => {
      const event = frame.event as
        | { op?: string; boundaryID?: string }
        | undefined;
      const page = frame.outcome as {
        ok?: boolean;
        result?: { session?: { revert?: { boundaryID: string } } };
      } | undefined;
      return frame.t === "content" && event?.op === "session.revert" &&
          event.boundaryID === user ||
        page?.ok === true && page.result?.session?.revert?.boundaryID === user;
    })
  ).toBe(true);
  await expect(page.locator(".otk-revert-group")).toContainText(
    "Reverted from",
  );
  // Decisions 1/20 preserve pre-prompt native controls; revert removes real prompts/replies.
  const reverted = async () => {
    await expect(
      page.locator(
        "[data-message][data-role=user], [data-message][data-role=assistant]",
      ),
    ).toHaveCount(0);
    if (v2) {
      await expect(page.locator("[data-message][data-role=context]"))
        .toHaveCount(2);
      for (const control of controls) {
        await expect(page.locator(`[data-message="${control.id}"]`))
          .toContainText(
            control.type === "agent-switched" ? "build" : "scripted",
          );
        await expect(
          page.locator(`[data-native-record="opencode-v2/${control.type}"]`),
        ).toBeVisible();
      }
    } else await expect(page.locator("[data-message]")).toHaveCount(0);
  };
  await reverted();
  await page.locator(".otk-revert-group .otk-record-group-toggle").click();
  await expect(page.locator(".otk-revert-records")).toContainText(
    "revert.txt",
  );
  expect(await readFile(state.directory + "/revert.txt", "utf8")).toBe(
    "before\n",
  );
  await page.reload();
  await expect(page.locator(".otk-revert-group")).toHaveAttribute(
    "data-boundary",
    user,
  );
  await reverted();
});

function stagedRevertDiagnostics(page: Page) {
  const errors: string[] = [];
  page.on("request", (request) => {
    if (
      new URL(request.url()).pathname === "/api/operation-diagnostic" &&
      request.headers()["x-otk-operation"] === "Revealing-the-staged-revert"
    ) errors.push(request.headers()["x-otk-diagnostic-cause"] ?? "");
  });
  return errors;
}

async function sessionWithPrompt(
  state: import("../../fixtures/test-state.ts").TestState,
  title: string,
  text: string,
) {
  return await state.native<{ id: string }>("/session", "POST", {
    title,
    messages: [{ parts: [{ type: "text", text }] }],
  });
}

test("messages.staged-revert-reveals-and-stays-with-its-session", {
  tag: ["@messages", "@revert"],
}, async ({ state, page }) => {
  const sourceText = "Session A's rollback boundary";
  const destinationText = "Session B's live prompt";
  const source = await sessionWithPrompt(
    state,
    "Session A with staged revert",
    sourceText,
  );
  const destination = await sessionWithPrompt(
    state,
    "Session B without staged revert",
    destinationText,
  );
  const errors = stagedRevertDiagnostics(page);
  await openSession(state, page, destination.id);
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await expect(transcript).toContainText(destinationText);
  await openSession(state, page, source.id);
  await expect(transcript).toContainText(sourceText);
  const messages = await state.native<{ info: { id: string; role: string } }[]>(
    `/session/${source.id}/message`,
  );
  const boundary = messages.find(({ info }) => info.role === "user")!.info.id;
  await state.product("session.revert", {
    sessionID: source.id,
    messageID: boundary,
  });
  const group = transcript.locator(".otk-revert-group");
  await expect(group).toHaveAttribute("data-boundary", boundary);
  await expect(group).toBeInViewport();
  expect(errors).toEqual([]);

  const witness = await page.evaluateHandle(({ boundary, destination }) => {
    const leaks: string[] = [];
    const selector = '[aria-label="Transcript"]';
    const source = document.querySelector(selector);
    new MutationObserver(() => {
      if (!location.hash.endsWith(`/${destination}`)) return;
      for (const pane of Array.from(document.querySelectorAll(selector))) {
        if (
          pane !== source &&
          pane.querySelector(
            `.otk-revert-group[data-boundary="${CSS.escape(boundary)}"]`,
          )
        ) leaks.push(boundary);
      }
    }).observe(document, { childList: true, subtree: true });
    return leaks;
  }, { boundary, destination: destination.id });
  await openSession(state, page, destination.id);
  await expect(transcript).toContainText(destinationText);
  await expect(group).toHaveCount(0);
  await openSession(state, page, source.id);
  await expect(group).toHaveAttribute("data-boundary", boundary);
  expect(await witness.jsonValue()).toEqual([]);
  expect(errors).toEqual([]);
  await expect(page.getByText(/Revealing the staged revert.*failed/i))
    .toHaveCount(0);
});

test("messages.clearing-a-staged-revert-retires-its-pending-reveal", {
  tag: ["@messages", "@revert"],
}, async ({ state, page }) => {
  const text = "Return this message before the reveal settles";
  const session = await sessionWithPrompt(
    state,
    "Clear a staged revert before viewport settlement",
    text,
  );
  const errors = stagedRevertDiagnostics(page);
  await openSession(state, page, session.id);
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await expect(transcript).toContainText(text);
  const messages = await state.native<{ info: { id: string; role: string } }[]>(
    `/session/${session.id}/message`,
  );
  const boundary = messages.find(({ info }) => info.role === "user")!.info.id;
  const paint = await page.evaluateHandle(() => {
    const request = globalThis.requestAnimationFrame.bind(globalThis);
    const cancel = globalThis.cancelAnimationFrame.bind(globalThis);
    const held = new Map<number, FrameRequestCallback>();
    let id = 0;
    globalThis.requestAnimationFrame = (callback) => {
      held.set(--id, callback);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      if (id < 0) held.delete(id);
      else cancel(id);
    };
    return {
      pending: () => held.size,
      release() {
        globalThis.requestAnimationFrame = request;
        globalThis.cancelAnimationFrame = cancel;
        return new Promise<void>((resolve) => {
          request((time) => {
            for (const callback of held.values()) callback(time);
            request(() => resolve());
          });
        });
      },
    };
  });
  const group = transcript.locator(".otk-revert-group");
  try {
    await state.product("session.revert", {
      sessionID: session.id,
      messageID: boundary,
    });
    await expect.poll(() =>
      group.getAttribute("data-boundary", { timeout: 1000 })
    ).toBe(boundary);
    expect(await paint.evaluate((gate) => gate.pending())).toBeGreaterThan(0);
    const restore = group.getByRole("button", {
      name: "Restore conversation",
      exact: true,
    });
    await restore.dispatchEvent("click");
    await expect.poll(() => group.count()).toBe(0);
  } finally {
    await paint.evaluate((gate) => gate.release());
  }
  await expect(transcript).toContainText(text);
  expect(errors).toEqual([]);
  await expect(page.getByText(/Revealing the staged revert.*failed/i))
    .toHaveCount(0);
});

isolatedTest.describe("configured message details", () => {
  isolatedTest.use({ profile: "messages-native" });
  isolatedTest("messages.queued-answered-agent-details", {
    tag: ["@messages", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Message details",
    });
    await openSession(state, page, session.id);
    const reply = await state.controller.call<{ gate: string }>("queueScript", {
      lease: state.lease.lease,
      chunks: Array(20).fill("First reply continues. "),
      delay: 100,
      gate: "held",
    });
    await state.queue(["Queued prompt answered."]);
    await prompt(page, "First prompt");
    await expect(page.locator(`[data-session="${session.id}"]`))
      .toHaveAttribute("data-status", "busy");
    await expect(page.locator("[data-role=assistant] .otk-text"))
      .toBeAttached();
    await prompt(page, "Queued prompt");
    await expect(page.locator(".otk-queued")).toBeVisible();
    const agent = page.locator(".otk-reply-start .otk-entity-pill");
    // Streaming can move the footer away from a stationary pointer. Keyboard
    // focus retains the same reveal state independently of that layout change.
    await agent.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(agent).toBeFocused();
    // 2.105 WP6 moves the chip into muted footer metadata, but the shared
    // EntityPill keeps the regular foreground when it has keyboard focus.
    const foreground = await agent.evaluate((el) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--otk-fg)";
      el.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect(agent).toHaveCSS(
      "color",
      foreground,
    );
    await expect(page.locator("[data-role=user]").first()).toHaveCSS(
      "border-left-width",
      "0px",
    );
    await state.release(reply.gate);
    await expect(page.locator(`[data-session="${session.id}"]`))
      .toHaveAttribute("data-status", "idle", { timeout: 60_000 });
    await expect(page.locator(".otk-messages")).toContainText(
      "Queued prompt answered.",
    );
    await expect(page.locator(".otk-queued")).toHaveCount(0);
    await expect.poll(() =>
      page.locator("[data-role=assistant] .otk-message-footer").evaluateAll((
        footers,
      ) =>
        footers.length > 0 &&
        footers.every((footer) => /\ds/.test(footer.textContent!))
      )
    ).toBe(true);
    const footers = await page.locator(
      "[data-role=assistant] .otk-message-footer",
    ).allTextContents();
    expect(
      footers.every((footer) => /\ds/.test(footer)),
    ).toBe(true);
    await expect(page.locator(".otk-reply-start .otk-entity-pill")).toHaveText([
      "build",
      "build",
    ]);
    await expect(
      page.locator(".otk-messages p").filter({ hasText: /^(step|unknown)$/ }),
    ).toHaveCount(0);
    await expect(page.locator(".otk-message-footer .otk-copy-message svg"))
      .toHaveCount(footers.length);
  });
});
