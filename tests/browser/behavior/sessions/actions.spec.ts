// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  compactionBoundary,
  expectCompactionSummary,
  prompt,
  revealAcquired,
  settledNativeReply,
  toolScript,
} from "../../pages/transcript.ts";
import {
  contextMenu,
  sessionContext,
  viewByUrl,
} from "../../pages/sessions.ts";
import { nativeHistoryCount } from "../../pages/history.ts";
import { taskCrumb } from "../../pages/crumbs.ts";
import { expectOtkNotice } from "../../pages/otk-notice.ts";
import { send } from "../../pages/primary-action.ts";

test.use({ profile: "revert-native" });

function forkConfirmation(page: Page) {
  return page.getByRole("dialog", { name: "Fork session?", exact: true });
}

for (
  const entry of [
    "reply-icon",
    "reply-context",
    "session-context",
    "palette",
    "slash-submit",
    "slash-completion",
  ] as const
) {
  test(`sessions.D135-fork-consent-${entry}`, {
    tag: ["@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const title = "Release readiness review";
    const source = await state.native<{ id: string }>("/session", "POST", {
      title,
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    const frames = await wire(page);
    await openSession(state, page, source.id);
    await state.queue(["The verification checklist is ready for review."]);
    await prompt(page, "Summarize the release status");
    await settledNativeReply(
      state,
      source.id,
      "The verification checklist is ready for review.",
    );
    await expect(page.locator(`[data-session="${source.id}"]`)).toHaveAttribute(
      "data-status",
      "idle",
    );
    await revealAcquired(page, "[data-role=assistant]");
    const reply = page.locator("[data-role=assistant]").last();
    await expect(reply).toContainText("The verification checklist is ready");
    const sourceUrl = page.url();
    const bounded = entry === "reply-icon" || entry === "reply-context";
    const forkCalls = () =>
      frames.sent.filter(({ frame }) => frame.method === "session.fork");
    const dialog = forkConfirmation(page);
    const forkButton = dialog.getByRole("button", {
      name: "Fork",
      exact: true,
    });
    const cancelButton = dialog.getByRole("button", {
      name: "Cancel",
      exact: true,
    });

    async function requestConfirmation() {
      switch (entry) {
        case "reply-icon":
          await reply.locator(".otk-entity-pill").click();
          await reply.locator('[data-message-command="reply.fork"]').click();
          break;
        case "reply-context":
          await reply.locator(".otk-text").click({ button: "right" });
          await page.locator(
            `${contextMenu} [data-context-command="reply.fork"]`,
          )
            .click();
          break;
        case "session-context":
          await sessionContext(
            page,
            `[data-session="${source.id}"]`,
            "session.fork",
          );
          break;
        case "palette":
          await page.getByRole("button", {
            name: "Search commands",
            exact: true,
          }).click();
          await page.locator("input[name=command-search]").fill("Fork session");
          await page.locator('[data-command="session.fork"]').click();
          break;
        case "slash-submit":
          await promptBox(page).fill("/fork");
          await send(page).click();
          break;
        case "slash-completion": {
          await promptBox(page).fill("/for");
          await page.getByRole("option", { name: /^\/fork\b/ }).click();
          break;
        }
      }
      await expect(dialog).toBeVisible();
      expect(await dialog.evaluate((element) => element.matches(":modal")))
        .toBe(true);
      await expect(dialog.locator("p")).toHaveText(
        bounded
          ? /^Create a fork of "Release readiness review" through the reply at \d{1,2}:\d{2}(?:\s[AP]M)?\.$/
          : `Create a fork of "${title}" using the whole session.`,
      );
      await expect(forkButton).toBeEnabled();
      await expect(cancelButton).toBeEnabled();
      await expect(page).toHaveURL(sourceUrl);
      expect(forkCalls()).toHaveLength(0);
    }

    await requestConfirmation();
    if (entry === "reply-icon") await page.keyboard.press("Escape");
    else await cancelButton.click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(sourceUrl);
    await expect(page.getByText(`Forked from "${title}"`, { exact: true }))
      .toHaveCount(0);
    expect(forkCalls()).toHaveLength(0);

    await requestConfirmation();
    if (entry === "reply-context" || entry === "session-context") {
      await page.screenshot({
        path: info.outputPath(
          `d135-product-${bounded ? "bounded" : "whole"}.png`,
        ),
        animations: "disabled",
        fullPage: true,
      });
    }
    expect(forkCalls()).toHaveLength(0);
    if (entry === "reply-icon") {
      await forkButton.focus();
      await expect(forkButton).toBeFocused();
      await page.keyboard.press("Enter");
    } else await forkButton.click();
    await expect(dialog).toHaveCount(0);
    await expect(page).not.toHaveURL(sourceUrl);
    const forkID = new URL(page.url()).hash.split("/").at(-1)!;
    await expect(taskCrumb(page, forkID)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expectOtkNotice(page, {
      title: `Forked from "${title}"`,
      kind: "info",
      lifetime: "timed",
    });
    const sent = forkCalls();
    expect(sent).toHaveLength(1);
    expect(sent[0].frame.params?.sessionID).toBe(source.id);
    if (bounded) {
      expect(sent[0].frame.params?.through).toEqual(expect.any(String));
    } else expect(sent[0].frame.params?.through).toBeUndefined();
    expect(
      frames.sent.filter(({ frame }) => frame.method === "session.command"),
    )
      .toHaveLength(0);
  });
}

for (const placement of ["discovered", "assigned", "closed"] as const) {
  test(`sessions.D103-fork-${placement}-places-and-opens`, {
    tag: ["@sessions", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const source = await state.native<{ id: string }>("/session", "POST", {
      title: "Fork source",
    });
    const task = placement === "discovered"
      ? undefined
      : await state.product("tasks.create", {
        directory: state.directory,
        name: "Source task",
        sessions: [source.id],
      });
    const frames = await wire(page);
    await openSession(state, page, source.id);
    if (placement === "closed") {
      await state.product("tasks.close", { id: task!.id });
      await expect(page.locator(`[data-tab="${task!.id}"]`)).toHaveCount(0);
    }
    frames.hold((frame, request) =>
      frame.t === "request.result" && request?.method === "session.fork"
    );
    try {
      await sessionContext(
        page,
        `[data-session="${source.id}"]`,
        "session.fork",
      );
      await forkConfirmation(page).getByRole("button", {
        name: "Fork",
        exact: true,
      }).click();
      await expect(
        page.locator(`.otk-session-row[data-session="${source.id}"]`).first(),
      ).toHaveAttribute("aria-busy", "true");
      await expect.poll(() => frames.held.length).toBe(1);
    } finally {
      frames.release();
    }
    await expect(page).toHaveURL(/#\/local\//);
    await expect(page).not.toHaveURL(new RegExp(`${source.id}$`));
    const forkID = new URL(page.url()).hash.split("/").at(-1)!;
    const fork = await state.product("session.get", { sessionID: forkID });
    const records = await state.product("tasks.list", {
      directory: state.directory,
    });
    const saved = records.find(({ sessions }) => sessions.includes(forkID));
    expect(saved?.sessions).toEqual(task ? [source.id, forkID] : [forkID]);
    expect(saved?.closed).not.toBe(true);
    if (task) expect(saved?.id).toBe(task.id);
    else {
      expect(saved?.name).toBe(fork.title);
      expect(records.some(({ sessions }) => sessions.includes(source.id))).toBe(
        false,
      );
    }
    await expect(taskCrumb(page, forkID)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.locator(`[data-tab="${saved!.id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // The fixture's inbox uses a separate view lease. Task selection checks
    // the saved open marks directly, not just the current session's crumb.
    expect(
      (await state.product("tasks.select", {
        id: saved!.id,
        preferred: forkID,
      }))?.sessionID,
    )
      .toBe(forkID);
    if (task) {
      await viewByUrl(state, page, source.id);
      await expect(taskCrumb(page, source.id)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(taskCrumb(page, forkID)).toBeVisible();
      await page.reload();
      await expect(taskCrumb(page, forkID)).toBeVisible();
    } else {
      await viewByUrl(state, page, source.id);
      expect(
        (await state.product("tasks.destination", { sessionID: source.id }))
          ?.hierarchy?.membership?.kind,
      )
        .toBe("unassigned");
      await page.reload();
      await page.locator(`[data-tab="${saved!.id}"]`).click();
      await expect(taskCrumb(page, forkID)).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
    expect(frames.sent.some(({ frame }) =>
      frame.method === "sessions.opened" &&
      frame.params?.sessionID === forkID && frame.params.opened === true
    )).toBe(false);
  });
}

test("sessions.D103-fork-reopens-without-stealing-focus", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Closed source",
  });
  const other = await state.native<{ id: string }>("/session", "POST", {
    title: "Other session",
  });
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Closed task",
    sessions: [source.id],
  });
  const frames = await wire(page);
  await openSession(state, page, source.id);
  await state.product("tasks.close", { id: task.id });
  await expect(page.locator(`[data-tab="${task.id}"]`)).toHaveCount(0);
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "session.fork"
  );
  try {
    await sessionContext(page, `[data-session="${source.id}"]`, "session.fork");
    await forkConfirmation(page).getByRole("button", {
      name: "Fork",
      exact: true,
    }).click();
    await expect.poll(() => frames.held.length).toBe(1);
    await viewByUrl(state, page, other.id);
    const result = await state.product("tasks.select", { id: task.id });
    expect(result?.task.closed).not.toBe(true);
    expect(result?.task.sessions).toEqual([source.id, expect.any(String)]);
    expect(result?.sessionID).toBe(result?.task.sessions[1]);
  } finally {
    frames.release();
  }
  await expect(page.getByText(/Forked from "Closed source"/)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${other.id}$`));
});
interface Message {
  info: {
    id: string;
    role: string;
    type?: string;
    status?: string;
    parentID?: string;
    time: { completed?: number };
  };
  parts: { type: string; text?: string }[];
}
async function deletedDetails(page: Page, id: string, title: string) {
  const row = page.locator(`[data-session="${id}"]`);
  await expect(row).toHaveClass(/is-deleted/);
  // Issue 2.96: SidebarRow's action owns the accessible name, not its frame.
  const action = row.getByRole("button");
  await expect(action).toHaveAccessibleName(/^Deleted session, /);
  await expect(row.locator(".otk-sidebar-title-text")).toHaveText(title);
  await expect(row.locator(".otk-sidebar-title-text")).toHaveCSS(
    "text-decoration-line",
    /line-through/,
  );
  await action.click();
  await expect(page).toHaveURL(new RegExp(`${id}$`));
  const details = page.locator(".otk-deleted-session");
  await expect(details).toContainText(title);
  await expect(details.locator("dd").filter({ hasText: id })).toBeVisible();
  await expect(details.locator("p")).toHaveText(
    /^Deleted (through OTK|from the agent service) on /,
  );
  await expect(page.locator(".otk-prompt,[data-role=assistant]")).toHaveCount(
    0,
  );
}

test("sessions.compact-real-duration-queued-behind-current-work", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  const s = await state.native<{ id: string }>("/session", "POST", {
    title: "Compact session",
  });
  const background = await state.native<{ id: string }>("/session", "POST", {
    title: "Background session",
  });
  await openSession(state, page, s.id);
  await state.queue(["Context ready."]);
  await prompt(page, "Give context for compaction");
  await expect(page.locator(".otk-messages")).toContainText("Context ready.");
  await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await sessionContext(page, `[data-session="${background.id}"]`);
  await expect(
    page.locator(`${contextMenu} [data-context-command="session.compact"]`),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    chunks: ["## Objective\n\nLong compaction summary."],
    delay: 20_000,
  });
  await sessionContext(page, `[data-session="${s.id}"]`, "session.compact");
  // NT4: V1 compaction is a plugin boundary record whose summary is in its
  // closed body; V2 keeps the divider and summary in the flow.
  const compaction = compactionBoundary(state);
  await expect(page.locator(compaction.title)).toHaveText(compaction.running);
  await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
    "data-status",
    "busy",
  );
  // A running compaction is active work with the one in-flow progress.
  await expect(page.locator(".otk-response-progress")).toHaveCount(0);
  await expect(
    page.locator(
      '.otk-boundary[data-phase="live"] .otk-status-light[data-state="working"]',
    ),
  ).toBeVisible();
  expect(
    await page.locator(compaction.selector).evaluate((e) =>
      !e.closest(".otk-user-bubble") &&
      !e.closest("[data-message]")!.querySelector(".otk-user-bubble")
    ),
  ).toBe(true);
  await expectCompactionSummary(
    state,
    page,
    "Long compaction summary.",
    30_000,
  );
  await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await expect(page.locator(compaction.title)).toHaveText(
    compaction.completed,
  );
  await expect(page.locator(".otk-session-error")).toHaveCount(0);
  // D131 publishes complete lines during a busy turn. Keep the finish gate
  // closed while the queued compaction is checked against real output.
  const first = await state.queue(["Busy reply finished.\n"], "held"),
    summary = await state.queue(
      ["## Objective\n\nQueued compaction summary."],
      "held",
    );
  await prompt(page, "Keep working until released");
  await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
    "data-status",
    "busy",
  );
  await expect(page.locator(".otk-messages")).toContainText(
    "Busy reply finished.",
  );
  const requests =
    (await state.observe<{ requests: unknown[] }>()).requests.length;
  const queuedKind = /data-native-record="([^"]+)"/.exec(compaction.queued)![1];
  const boundaryIDs = () =>
    page.evaluate(({ name, sessionID }) => {
      const messages = (globalThis as typeof globalThis & {
        transcriptPublication?: Map<string, import("@otk/protocol").Message>;
      }).transcriptPublication;
      return [...messages?.values() ?? []].filter((message) =>
        message.sessionID === sessionID &&
        message.parts.some((part) =>
          part.kind === "external" && part.name === name
        )
      ).map((message) => message.id);
    }, { name: queuedKind, sessionID: s.id });
  const priorBoundaries = await boundaryIDs();
  await sessionContext(page, `[data-session="${s.id}"]`, "session.compact");
  // Both V1 markers have the same native label. Bind the new boundary identity,
  // never the first matching label or the already-completed compaction.
  let queuedBoundary: string | undefined;
  await expect.poll(async () => {
    const ids = await boundaryIDs();
    const added = ids.filter((id) => !priorBoundaries.includes(id));
    queuedBoundary = added.length === 1 ? added[0] : undefined;
    return added.length;
  }).toBe(1);
  await expect(
    page.locator(`[data-virtual-key=${JSON.stringify(queuedBoundary)}]`)
      .locator(compaction.queued).filter({
        hasText: new RegExp(`^${compaction.queuedLabel}$`),
      }),
  ).toBeVisible();
  // This turn's unfinished reply still owns progress; a queued compaction
  // cannot claim it. Live compaction itself is covered above (2.141).
  await expect(page.locator(".otk-response-progress")).toHaveCount(1);
  await expect(page.locator('.otk-boundary[data-phase="live"]')).toHaveCount(0);
  const history = await state.native<Message[]>(`/session/${s.id}/message`);
  const v2 = state.controller.info!.version.startsWith("2.");
  const queued = v2
    ? await state.native<{ type: string }[]>(`/session/${s.id}/inbox`)
    : [];
  expect(
    v2
      ? [
        ...history.filter((m) => m.info.type === "compaction").map((m) =>
          m.info.status === "completed" ? "Session compacted" : "Compacting..."
        ),
        ...queued.filter((item) => item.type === "compaction").map(() =>
          "Compacting..."
        ),
      ]
      : history.filter((m) => m.parts.some((p) => p.type === "compaction")).map(
        (m) =>
          history.some((r) =>
              r.info.role === "assistant" && r.info.parentID === m.info.id &&
              r.info.time.completed !== undefined
            )
            ? "Session compacted"
            : "Compacting...",
      ),
  ).toEqual(["Session compacted", "Compacting..."]);
  // Every native record counts, including V2 lifecycle records the
  // V1-shaped fixture facade omits.
  await expect(page.locator(".otk-message-flow")).toHaveAttribute(
    "data-message-count",
    String((await nativeHistoryCount(state, s.id)) + queued.length),
  );
  expect((await state.observe<{ requests: unknown[] }>()).requests.length).toBe(
    requests,
  );
  await state.release(first.gate);
  await expectCompactionSummary(state, page, "Queued compaction summary.");
  expect((await state.observe<{ requests: unknown[] }>()).requests.length)
    .toBeGreaterThan(requests);
  await state.release(summary.gate);
  await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await expect.poll(() =>
    page.locator(compaction.title).evaluateAll(
      (es, completed) =>
        es.length > 0 &&
        es.every((e) =>
          new RegExp(completed).test(e.textContent ?? "") &&
          !e.closest(".otk-user-bubble")
        ),
      typeof compaction.completed === "string"
        ? `^${compaction.completed}$`
        : compaction.completed.source,
    )
  ).toBe(true);
  await expect(page.locator(".otk-session-error")).toHaveCount(0);
});

test("sessions.compact-native-http-failure-one-owned-feedback", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const s = await state.native<{ id: string }>("/session", "POST", {
    title: "Compact error",
  });
  await openSession(state, page, s.id);
  await expect(page.locator(".otk-model-picker:not([inert] *)")).toBeVisible();
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "freeze",
  });
  await sessionContext(page, `[data-session="${s.id}"]`, "session.compact");
  const primary = page.locator(".otk-prompt [data-primary-action]");
  await expect(primary).toHaveAccessibleDescription(
    /Checking whether this finished/,
  );
  await expect(page.locator(".otk-operation-feedback")).toHaveCount(0);
  await expect(page.locator(".otk-session-error")).toHaveCount(0);
  // ERR5 gives this view one full retained presentation, not a second transient
  // copy. A native failure cause remains visible even while outcome is unknown.
  const record = page.locator('[data-native-record$="/request-failure"]');
  await expect(record).toHaveCount(1);
  await expect(record).toHaveAttribute("role", "status");
  await expect(record).toContainText("Compact refused");
  await expect(record).toContainText("HTTP 500");
  await expect(record).toContainText("Compact refused (HTTP 500)");
  await expect(
    page.locator(".otk-failure-content").filter({ hasText: "Compact refused" }),
  ).toHaveCount(1);
  await expect(primary).not.toHaveAccessibleDescription(
    /Compact refused|HTTP 500/,
  );
  await expect(record.locator(".otk-failure-recovery")).toHaveCount(0);
});

test(
  "sessions.inclusive-grouped-fork-shared-files-original-draft-and-full-fork",
  { tag: ["@sessions", "@isolated"] },
  async ({ isolatedState: state, page, context }, info) => {
    const completeTurn = async (id: string, input: string, reply: string) => {
      await prompt(page, input);
      // Forking consumes completed history, not the intermediate tool turn.
      await settledNativeReply(state, id, reply);
      await expect(page.locator(".otk-messages")).toContainText(reply);
      await expect(page.locator(`[data-session="${id}"]`)).toHaveAttribute(
        "data-status",
        "idle",
      );
    };
    const original = await state.native<{ id: string }>("/session", "POST", {
      title: "Fork source",
    });
    await openSession(state, page, original.id);
    await toolScript(state, "bash", {
      command: "pwd",
      description: "Read shared directory",
    }, "First grouped reply.");
    await completeTurn(original.id, "First prompt", "First grouped reply.");
    await state.queue(["Second reply."]);
    await completeTurn(original.id, "Second prompt", "Second reply.");
    await revealAcquired(page, "[data-role=assistant]");
    // WP2: reply identity is now the shared entity pill.
    await page.locator("[data-role=assistant] .otk-entity-pill").first()
      .click();
    await page.locator(
      '[data-role=assistant] [data-message-command="reply.fork"]',
    ).first().click();
    await forkConfirmation(page).getByRole("button", {
      name: "Fork",
      exact: true,
    }).click();
    await expect(page).not.toHaveURL(new RegExp(`${original.id}$`));
    const forkToast = page.locator(".otk-toast").filter({
      hasText: /Forked from/,
    });
    await expect(forkToast).toBeVisible();
    await expect(forkToast.locator(".otk-toast-line")).toHaveAccessibleName(
      /Files are shared with the original/,
    );
    await forkToast.locator(".otk-toast-close").click();
    const fork = new URL(page.url()).hash.split("/").at(-1)!;
    await expect(page.locator("[data-role=user]")).toHaveCount(1);
    await expect(page.locator("[data-role=assistant]")).toHaveCount(1);
    await expectPrompt(promptBox(page), "");
    expect(
      (await state.native<Message[]>(`/session/${fork}/message`)).map((m) =>
        m.info.role
      ),
    ).toEqual(["user", "assistant", "assistant"]);
    const bubble = page.locator("[data-role=user] .otk-user-bubble");
    await revealAcquired(page, "[data-role=user] .otk-user-bubble");
    await bubble.focus();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: state.url,
    });
    await page.locator('[data-role=user] [data-message-command="prompt.copy"]')
      .click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("First prompt");
    await toolScript(state, "bash", {
      command: "echo shared > fork-shared.txt",
      description: "Write shared file",
    }, "Shared file written.");
    await completeTurn(
      fork,
      "Fork writes a shared file",
      "Shared file written.",
    );
    await expect(forkToast).toHaveCount(0);
    expect(await readFile(state.directory + "/fork-shared.txt", "utf8")).toBe(
      "shared\n",
    );
    await openSession(state, page, original.id);
    const originalHistory = await state.native<Message[]>(
      `/session/${original.id}/message`,
    );
    const texts = (history: Message[]) =>
      history.filter((m) => m.info.role === "user").flatMap((m) =>
        m.parts.filter((p) => p.type === "text").map((p) => p.text)
      );
    expect(texts(originalHistory)).toEqual(["First prompt", "Second prompt"]);
    await expect(page.locator(".otk-message-flow")).toHaveAttribute(
      "data-message-count",
      String(await nativeHistoryCount(state, original.id)),
    );
    await promptBox(page).fill("Keep original draft");
    await sessionContext(
      page,
      `[data-session="${original.id}"]`,
      "session.fork",
    );
    await forkConfirmation(page).getByRole("button", {
      name: "Fork",
      exact: true,
    }).click();
    await expect(page).not.toHaveURL(new RegExp(`${original.id}$`));
    await expect(forkToast).toBeVisible();
    await forkToast.locator(".otk-toast-close").focus();
    const fullFork = new URL(page.url()).hash.split("/").at(-1)!;
    const history = await state.native<Message[]>(
      `/session/${fullFork}/message`,
    );
    expect(texts(history)).toEqual(["First prompt", "Second prompt"]);
    // data-message-count is the native message count; V2 natives include
    // selection/idle records that the V1-shaped fixture facade omits.
    await expect(page.locator(".otk-message-flow")).toHaveAttribute(
      "data-message-count",
      String(await nativeHistoryCount(state, fullFork)),
    );
    await expectPrompt(promptBox(page), "");
    const dismiss = forkToast.locator(".otk-toast-close");
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await info.attach(`fork-notice-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
      expect(
        await dismiss.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          ));
        }),
      ).toBe(true);
    }
    await dismiss.click();
    await expect(forkToast).toHaveCount(0);
    await openSession(state, page, original.id);
    await expectPrompt(promptBox(page), "Keep original draft");
  },
);

test(
  "sessions.rename-only-invoking-tab-chip-row-cancel-empty-blur-and-reload",
  { tag: ["@sessions", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const s = await state.native<{ id: string }>("/session", "POST", {
      title: "Session actions",
    });
    const finishing = await state.queue(["Renamed completion"], "held");
    await state.product("session.prompt", {
      sessionID: s.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Work while this phantom is renamed" }],
    });
    await openSession(state, page, s.id);
    await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
      "data-status",
      "busy",
    );
    for (
      const [origin, selector] of [[
        "chip",
        `[data-crumb="${s.id}"]`,
      ], ["row", `[data-session="${s.id}"]`]]
    ) {
      await sessionContext(page, selector, "session.rename");
      const editor = page.locator(".otk-title-editor");
      await expect(editor).toHaveCount(1);
      await expect(editor).toHaveAttribute("data-origin", origin);
      await expect(editor.locator("input")).toBeFocused();
      expect(
        await editor.locator("input").evaluate((e) =>
          (e as HTMLInputElement).selectionStart === 0 &&
          (e as HTMLInputElement).selectionEnd ===
            (e as HTMLInputElement).value.length
        ),
      ).toBe(true);
      await page.keyboard.insertText(`Renamed from ${origin}`);
      await page.keyboard.press("Enter");
      await expect(editor).toHaveCount(0);
      // Issue 2.122 closes the editor on submit, not on rename settlement.
      await expect(page.locator(selector).locator(".otk-rename-pending"))
        .toHaveCount(0);
      const label = page.locator(
        `[data-session="${s.id}"] .otk-sidebar-title-text`,
      );
      await expect(label).toHaveText(`Renamed from ${origin}`);
      expect((await state.native<{ title: string }>(`/session/${s.id}`)).title)
        .toBe(`Renamed from ${origin}`);
      if (origin === "chip") {
        await state.release(finishing.gate);
        await expect(page.locator(`[data-session="${s.id}"]`)).toHaveAttribute(
          "data-status",
          "idle",
        );
        await state.product("sessions.seen", {
          sessionID: s.id,
          terminal: (await state.product("sessions.finishes", {}))[s.id] ?? 0,
        });
        await page.reload();
        await expect(page.locator('[data-tab="discovered"]')).toHaveAttribute(
          "aria-selected",
          "true",
        );
        expect(
          (await state.product("tasks.list", { directory: state.directory }))
            .some((task) => task.sessions.includes(s.id)),
        ).toBe(false);
        await expect(page.locator(`[data-tab="${s.id}"]`)).toHaveCount(0);
      }
    }
    await sessionContext(page, `[data-session="${s.id}"]`, "session.rename");
    await page.locator(".otk-title-editor input").fill("Cancelled title");
    await page.keyboard.press("Escape");
    await expect(page.locator(".otk-title-editor")).toHaveCount(0);
    await sessionContext(page, `[data-session="${s.id}"]`, "session.rename");
    await page.locator(".otk-title-editor input").fill("");
    await page.keyboard.press("Enter");
    await expect(page.locator(".otk-title-editor")).toHaveCount(0);
    await sessionContext(page, `[data-session="${s.id}"]`, "session.rename");
    await page.locator(".otk-title-editor input").fill("Committed on blur");
    await promptBox(page).click();
    await expect(page.locator(".otk-title-editor")).toHaveCount(0);
    const rowTitle = page.locator(
      `[data-session="${s.id}"] .otk-sidebar-title-text`,
    );
    await expect(rowTitle.locator(".otk-rename-pending")).toHaveCount(0);
    await expect(rowTitle).toHaveText("Committed on blur");
    await page.reload();
    await expect(rowTitle).toHaveText("Committed on blur");
  },
);

test(
  "sessions.working-family-delete-aborts-before-removal-and-retains-details",
  { tag: ["@sessions", "@isolated"] },
  async ({ isolatedState: state, page }, info) => {
    const root = await state.native<{ id: string; nativeID: string }>(
      "/session",
      "POST",
      { title: "Working family" },
    );
    const child = await state.native<{ id: string }>("/session", "POST", {
      title: "Family helper",
      parentID: root.id,
    });
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      // D131 requires a complete line to prove live output before abort.
      chunks: Array(30).fill("Still working.\n"),
      delay: 1000,
    });
    await state.product("session.prompt", {
      sessionID: root.id,
      mode: "normal",
      parts: [{ kind: "text", text: "Keep working until interrupted" }],
      model: { provider: "fake", model: "scripted" },
    });
    await openSession(state, page, root.id);
    await expect(page.locator(`[data-session="${root.id}"]`)).toHaveAttribute(
      "data-status",
      "busy",
    );
    // Admission precedes provider acquisition. Delete actual streaming work,
    // not an admitted request whose queued script has not been consumed yet.
    await expect(page.locator("[data-role=assistant] .otk-text"))
      .toContainText("Still working.");
    const item = page.locator(
      `${contextMenu} [data-context-command="session.delete"]`,
    );
    await sessionContext(page, `[data-crumb="${root.id}"]`);
    await item.click();
    await expect(item).toHaveText(
      "Press again to stop and delete, including 1 helper",
    );
    await page.keyboard.press("Escape");
    await sessionContext(page, `[data-crumb="${root.id}"]`);
    await item.click();
    await expect(item).toHaveClass(/is-armed/);
    await item.click();
    await expect(
      page.locator(`[data-tab="${root.id}"],[data-tab="${child.id}"]`),
    ).toHaveCount(0);
    await expect(page).toHaveURL(/#project\//);
    expect(
      (await state.observe<{ transport: { mutationDetails: string[] } }>())
        .transport.mutationDetails,
    ).toEqual([
      `POST /session/${root.nativeID}/abort`,
      `DELETE /session/${root.nativeID}`,
    ]);
    await expect(state.native(`/session/${child.id}`)).rejects.toThrow("404");
    await deletedDetails(page, root.id, "Working family");
    await deletedDetails(page, child.id, "Family helper");
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await info.attach(`deletion-family-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
  },
);

test("sessions.delete-dirty-guard-pointer-keyboard-disarm-native-removal", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const s = await state.native<{ id: string; nativeID: string }>(
    "/session",
    "POST",
    { title: "Draft to protect" },
  );
  await openSession(state, page, s.id);
  await promptBox(page).fill("Keep this unsent draft");
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await sessionContext(page, `[data-crumb="${s.id}"]`, "session.close");
  await expect(page).toHaveURL(/#project\//);
  expect(dialogs).toEqual([]);
  await openSession(state, page, s.id);
  await expectPrompt(promptBox(page), "Keep this unsent draft");
  const item = page.locator(
    `${contextMenu} [data-context-command="session.delete"]`,
  );
  await sessionContext(page, `[data-session="${s.id}"]`);
  await expect(
    page.locator(`${contextMenu} [data-context-command="session.compact"]`),
  ).toBeVisible();
  await item.click();
  await expect(item).toHaveText("Press again to delete");
  await item.click();
  await expect(page.locator(contextMenu)).toHaveCount(0);
  const confirmation = page.getByRole("dialog", { name: "Confirm action" });
  await expect(confirmation).toContainText("Discard your unsent input");
  await confirmation.getByRole("button", { name: "Cancel", exact: true })
    .click();
  expect((await state.native<{ id: string }>(`/session/${s.id}`)).id).toBe(
    s.nativeID,
  );
  await expectPrompt(promptBox(page), "Keep this unsent draft");
  await sessionContext(page, `[data-crumb="${s.id}"]`);
  await item.click();
  await expect(item).toHaveText("Press again to delete");
  await item.click();
  await confirmation.getByRole("button", { name: "Continue", exact: true })
    .click();
  await expect(page.locator(`[data-tab="${s.id}"]`)).toHaveCount(0);
  await expect(page).toHaveURL(/#project\//);
  await expect(state.native(`/session/${s.id}`)).rejects.toThrow("404");
  await deletedDetails(page, s.id, "Draft to protect");
  const empty = await state.native<{ id: string }>("/session", "POST", {
    title: "Empty draft",
  });
  await openSession(state, page, empty.id);
  await sessionContext(page, `[data-crumb="${empty.id}"]`);
  await expect(
    page.locator(`${contextMenu} [data-context-command="session.compact"]`),
  ).toBeVisible();
  await item.click();
  await expect(item).toHaveText("Press again to delete");
  await page.locator(`${contextMenu} [data-context-command="session.rename"]`)
    .hover();
  await expect(item).toHaveText("Delete");
  await item.click();
  await expect(item).toHaveText("Press again to delete");
  await page.keyboard.press("ArrowUp");
  await expect(item).toHaveText("Delete");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(item).toHaveText("Press again to delete");
  await page.keyboard.press("Tab");
  await expect(page.locator(contextMenu)).toHaveCount(0);
  await sessionContext(page, `[data-crumb="${empty.id}"]`);
  await item.click();
  await expect(item).toHaveText("Press again to delete");
  await item.click();
  await expect(page.locator(`[data-tab="${empty.id}"]`)).toHaveCount(0);
  await expect(page).toHaveURL(/#project\//);
  expect(dialogs).toEqual([]);
  await expect(state.native(`/session/${empty.id}`)).rejects.toThrow("404");
  await deletedDetails(page, empty.id, "Empty draft");
});
