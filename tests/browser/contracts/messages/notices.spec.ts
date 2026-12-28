// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { openWork, revealAcquired } from "../../pages/transcript.ts";

test.describe("Transcript read notices", () => {
  test.use({ profile: "messages-tools" });

  test("messages.transient-transcript-read-recovers-without-global-notice", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    const text = "Keep this last good message visible";
    const { id } = await state.native<{ id: string }>("/session", "POST", {
      title: "Recovering transcript",
      messages: [{ parts: [{ type: "text", text }] }],
    });
    await state.product("prefs.set", { key: "notify.toast", value: true });
    await page.addInitScript(() => {
      const original = AbortSignal.timeout.bind(AbortSignal);
      let deadline: AbortController | undefined;
      AbortSignal.timeout = (ms) => {
        if (ms !== 75_000) return original(ms);
        deadline = new AbortController();
        return deadline.signal;
      };
      Object.defineProperty(window, "expireTranscriptRead", {
        value: () =>
          deadline!.abort(new DOMException("Timed out", "TimeoutError")),
      });
      const notices: string[] = [];
      Object.defineProperty(window, "transcriptReadNotices", {
        value: notices,
      });
      new MutationObserver((changes) => {
        const selector = '.otk-toast[data-note^="notice/"]';
        for (const change of changes) {
          for (const node of Array.from(change.addedNodes)) {
            if (!(node instanceof Element)) continue;
            const cards = node.matches(selector)
              ? [node]
              : Array.from(node.querySelectorAll(selector));
            for (const card of cards) {
              if (/Loading messages failed/.test(card.textContent ?? "")) {
                notices.push(card.textContent!);
              }
            }
          }
        }
      }).observe(document, { childList: true, subtree: true });
    });
    const socket = await wire(page);
    await openSession(state, page, id);
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    const painted = transcript.getByText(text, { exact: true });
    await expect(painted).toBeVisible();
    socket.hold((frame, request) =>
      request?.method === "session.messages" &&
      request.params?.sessionID === id && request.params.before === undefined &&
      (frame.t === "load.chunk" || frame.t === "request.result")
    );
    // The browser no longer owns a current cut but must keep the painted
    // session while it reacquires.
    socket.fault({
      t: "content",
      sessionID: id,
      event: { op: "stream.reconcile" },
    });
    const result = async () => {
      await expect.poll(() =>
        socket.held.some(({ frame }) => frame.t === "request.result")
      ).toBe(true);
      return socket.held.find(({ frame }) => frame.t === "request.result")!
        .frame;
    };
    const first = await result();
    socket.held.splice(0);
    socket.fault({
      ...first,
      outcome: {
        ok: false,
        error: {
          code: "native.unavailable",
          retry: "same-intent",
          diagnosticID: "recovering-native-read",
        },
      },
    });
    await expect(painted).toBeVisible();
    const second = await result();
    expect(second.ref).not.toEqual(first.ref);
    socket.held.splice(0);
    await page.evaluate(() => Reflect.get(window, "expireTranscriptRead")());
    await expect(painted).toBeVisible();
    const third = await result();
    expect(third.ref).not.toEqual(second.ref);
    socket.release();
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    await expect(painted).toBeVisible();
    expect(
      await page.evaluate(() => Reflect.get(window, "transcriptReadNotices")),
    ).toEqual([]);
  });
});

test.describe("V1 records", () => {
  test.use({ profile: "contract-messages-v1-notices" });
  test("messages.running-record-progress-survives-queued-prompt", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openSession(state, page, "tstv1-atmosphera");
    await expect(
      page.locator('[data-message="queued-prompt"] .otk-user-bubble'),
    ).toHaveText("Queued next prompt");
    const recordSelector = '[data-turn-path-members~="running-record"]';
    const record = page.locator(recordSelector);
    const progress = record.getByRole("status", {
      name: "Response in progress",
    });
    await expect(progress).toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(1);
    await page.reload();
    await expect(progress).toBeVisible();
    const screenshot = info.outputPath("running-record-progress.png");
    await page.screenshot({ path: screenshot });
    await info.attach("running-record-progress", {
      path: screenshot,
      contentType: "image/png",
    });
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "release",
    });
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);
    await page.reload();
    // Settled records rejoin the interval; inspect through its reveal owner.
    await revealAcquired(page, recordSelector);
    await expect(record).toContainText("Native work finished");
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);
    await expect(
      page.locator('[data-message="queued-prompt"] .otk-user-bubble'),
    ).toHaveText("Queued next prompt");
  });
  test("messages.v1-context-expansions-task-failure-and-summary", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await openSession(state, page, "tstv1-otk");
    const standaloneSelector = '[data-message="context"]';
    await revealAcquired(page, standaloneSelector);
    const standalone = page.locator(standaloneSelector);
    await expect(standalone).toHaveAttribute("data-role", "context");
    await expect(standalone.locator(".otk-tree-node").first()).toHaveClass(
      /is-outgoing/,
    );
    await expect(standalone.locator(".otk-user-bubble")).toHaveCount(0);
    await expect(page.locator('[data-turn-path-members~="context"]'))
      .toHaveCount(0);
    await expect(standalone.getByRole("button", { name: "Outgoing context" }))
      .toHaveAttribute("aria-expanded", "false");
    const prompt = page.locator('[data-message="prompt"]');
    await expect(prompt).toHaveAttribute("data-role", "user");
    await expect(prompt.locator(".otk-user-bubble")).toContainText(
      "Please investigate",
    );
    await expect(prompt.getByRole("button", { name: "Outgoing context" }))
      .toHaveAttribute("aria-expanded", "false");
    await prompt.getByRole("button", { name: "Outgoing context" }).click();
    await expect(prompt.locator("strong")).toHaveText("Attached context");
    await expect(prompt.locator("footer")).toHaveCount(1);
    const failed = page.locator('[data-turn-path-members~="task-notice"]');
    await expect(failed).toHaveAttribute("data-turn-path-kind", "error");
    await expect(failed).toHaveClass(/is-error/);
    await failed.locator(".otk-turn-path-chip").filter({
      hasText: /Helper failed/,
    }).click();
    await expect(failed.locator(".otk-failure-reason")).toHaveText(
      "The usage limit has been reached",
    );
    const reply = page.locator('[data-message="reply"]');
    await expect(reply.getByRole("alert")).toHaveCount(1);
    await expect(reply.getByRole("alert", {
      name:
        "Inspect retained records failed: Subagent failed: The usage limit has been reached",
      exact: true,
    })).toContainText("The usage limit has been reached");
    await expect(reply.locator(".otk-reply-end [aria-label^='Failed:']"))
      .toHaveCount(0);
    await revealAcquired(page, '[data-message="summary"]');
    await expect(page.locator('[data-message="summary"]')).toHaveAttribute(
      "data-role",
      "context",
    );
    const permissionSelector =
      '[data-turn-path-members~="permission:retained"]';
    const questionSelector = '[data-turn-path-members~="question:retained"]';
    await revealAcquired(page, permissionSelector);
    const permission = page.locator(permissionSelector);
    await expect(permission)
      .toContainText("Permission rejected");
    await revealAcquired(page, questionSelector);
    const question = page.locator(questionSelector);
    await expect(question)
      .toContainText("Question cancelled");
    await expect(permission).toHaveClass(/is-(error|permission-rejected)/);
    await expect(question).toHaveAttribute("data-turn-path-kind", "error");
    await expect(
      permission.locator(".otk-turn-path-chip-text"),
    ).toHaveText(
      "Permission rejected · bash: git status --short",
    );
    await expect(
      question.locator(".otk-turn-path-chip-text"),
    ).toHaveText(
      "Question cancelled · Verification: Run the focused checks?",
    );
    await expect(page.locator(
      '[data-message="retry:retained"], [data-turn-path-members~="retry:retained"]',
    )).toHaveCount(0);
    const work = await openWork(page.locator('[data-message="reply"]'));
    const retry = work.getByRole("group", { name: "Run attempts" });
    await expect(retry).toContainText("Free usage exceeded");
    const attempt = retry.getByRole("button", {
      name: "Attempt 1",
      exact: true,
    });
    if (await attempt.getAttribute("aria-expanded") === "false") {
      await attempt.click();
    }
    await expect(retry.getByRole("link", { name: "subscribe" }))
      .toHaveAttribute(
        "href",
        "https://opencode.ai/go",
      );
    await expect(
      retry.locator(".otk-tool-body > p").filter({ hasText: /^Retry 1$/ }),
    ).toHaveCount(0);
    await page.reload();
    await revealAcquired(page, standaloneSelector);
    await expect(standalone).toHaveAttribute("data-role", "context");
    await expect(prompt.locator(".otk-user-bubble")).toContainText(
      "Please investigate",
    );
  });

  test("messages.request-source-defaults-and-explicit-choices", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }) => {
    // Exercise the same D18 choices while the reader window can retire rows.
    await page.setViewportSize({ width: 1280, height: 520 });
    await openSession(state, page, "tstv1-otk");
    const titles = {
      permission: /Permission rejected/,
      question: /Question cancelled/,
    };
    const notice = async (kind: keyof typeof titles) => {
      const selector = `[data-turn-path-members~="${kind}:retained"]`;
      await revealAcquired(page, selector);
      const row = page.locator(selector);
      await expect(row).toBeInViewport();
      return {
        heading: row.locator(".otk-turn-path-chip").filter({
          hasText: titles[kind],
        }),
        source: row.getByRole("button", { name: "Source", exact: true }),
        preview: row.locator(".otk-native-preview"),
      };
    };
    const kinds = ["permission", "question"] as const;
    for (const kind of kinds) {
      await (await notice(kind)).heading.click();
      const { source, preview } = await notice(kind);
      await expect(source).toHaveAttribute("aria-expanded", "false");
      await expect(preview).toHaveCount(0);
    }
    await (await notice("permission")).source.click();
    await expect((await notice("permission")).preview).toContainText(
      '"permission":"bash"',
    );
    await expect((await notice("question")).preview).toHaveCount(0);
    await state.product("prefs.set", { key: "expandSource", value: true });
    await expect((await notice("question")).source).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await (await notice("permission")).source.click();
    await state.product("prefs.set", { key: "expandSource", value: false });
    await state.product("prefs.set", { key: "expandSource", value: true });
    const permission = await notice("permission");
    await expect(permission.source).toHaveAttribute("aria-expanded", "false");
    await expect(permission.preview).toHaveCount(0);
    await (await notice("permission")).heading.click();
    await (await notice("permission")).heading.click();
    await expect((await notice("permission")).source).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect((await notice("question")).source).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await page.reload();
    for (const kind of kinds) {
      await (await notice(kind)).heading.click();
      const { source, preview } = await notice(kind);
      await expect(source).toHaveAttribute("aria-expanded", "true");
      await expect(preview).toHaveCount(1);
    }
    await state.product("prefs.set", { key: "expandSource", value: false });
    for (const kind of kinds) {
      const { source, preview } = await notice(kind);
      await expect(source).toHaveAttribute("aria-expanded", "false");
      await expect(preview).toHaveCount(0);
    }
  });
});
test.describe("V2 records", () => {
  test.use({ profile: "contract-messages-notices" });
  test("messages.v2-boundaries-idle-error-and-distinct-retry-records", {
    tag: ["@messages", "@contracts"],
  }, async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1280, height: 1600 });
    await openSession(state, page, "tstv1-otk");
    const idle = page.locator('[data-turn-path-members~="msg_idle"]');
    await expect(idle).toHaveAttribute("data-turn-path-kind", "error");
    await expect(idle).toHaveClass(/is-error/);
    await expect(idle).toContainText("The usage limit has been reached");
    await revealAcquired(
      page,
      '[data-native-record="opencode-v2/model-switched"]',
    );
    await expect(
      page.locator('[data-native-record="opencode-v2/model-switched"]'),
    ).toContainText("Switched variant to high");
    await expect(
      page.locator('[data-native-record="opencode-v2/location-switched"]'),
    ).toContainText("Moved to /project/destination");
    const compaction = page.locator(
      '[data-native-record="opencode-v2/compaction"]',
    );
    await expect(compaction).toContainText("Context compacted");
    await expect(compaction.locator(".otk-token-count")).toHaveAccessibleName(
      "439.7K to 2.9K tokens",
    );
    await compaction.locator(".otk-boundary-plate").click();
    await expect(compaction.locator("strong")).toHaveText("Compaction summary");
    await expect(page.locator('[data-native-record="opencode-v2/retry"]'))
      .toHaveCount(0);
    await page.locator('[aria-label="Retrying (attempt 2)"]')
      .getByRole("button", { name: "Work log", exact: true }).click();
    const attempt = page.getByRole("group", { name: "Run attempts" });
    await expect(attempt.getByRole("button", { name: "Attempt 1" }))
      .toBeVisible();
    await expect(attempt).toContainText("Provider temporarily unavailable");
    await expect(attempt.locator("[data-native-record]")).toHaveCount(1);
    await expect(attempt.locator('[data-native-record="opencode-v2/retry"]'))
      .toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(1);
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await info.attach(`nt3-records-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    await page.reload();
    await expect(idle).toContainText("The usage limit has been reached");
  });
  test(
    "messages.v2-notices-preserve-separate-errors-rendered-results-and-request-outcomes",
    { tag: ["@messages", "@contracts"] },
    async ({ isolatedState: state, page }) => {
      await page.setViewportSize({ width: 1280, height: 1600 });
      await openSession(state, page, "tstv1-otk");
      const systemSelector = '[data-turn-path-members~="msg_system"]';
      const system = page.locator(systemSelector);
      await revealAcquired(page, systemSelector);
      await expect(system).toContainText("System");
      await expect(system).toContainText("Instructions updated: codemode");
      const failed = page.locator('[data-turn-path-members~="msg_failed"]');
      await expect(failed).toHaveClass(/is-error/);
      await expect(failed.getByRole("img", { name: "Failed" })).toBeVisible();
      await failed.locator(".otk-turn-path-chip").click();
      await expect(
        failed.getByRole("button", {
          name: "Junior details",
          exact: true,
        }),
      ).toHaveText("Junior");
      await expect(failed.locator(".otk-turn-path-chip-text")).toContainText(
        "Junior failed",
      );
      await expect(
        failed.getByRole("button", {
          name: /^Open helper session(?:$|:)/,
        }),
      )
        .toBeVisible();
      await expect(failed.getByRole("img", { name: "Failed" }).locator("svg"))
        .toHaveCSS("transform", "none");
      await expect(failed).toContainText("The usage limit has been reached");
      // Native source is the shared nested Source fold, closed by default.
      const source = failed.locator(".otk-native-source");
      await expect(source).toHaveCount(1);
      await expect(source.locator(".otk-tool-toggle")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await expect(failed.locator(".otk-native-preview")).toHaveCount(0);
      // The state is presented once, by its parameter row.
      await expect(failed.locator(".otk-native-parameters")).toContainText(
        "State",
      );
      await expect(
        failed.locator(".otk-tool-body > p").filter({ hasText: /^error$/ }),
      ).toHaveCount(0);
      // Plain and navigable values share one column edge and baseline offset.
      const rows = await failed.locator(".otk-native-parameters").evaluate((
        list,
      ) =>
        Array.from(list.querySelectorAll(":scope > dt")).map((dt) => {
          const label = dt.getBoundingClientRect(),
            value = dt.nextElementSibling!.querySelector(
              ".otk-native-value, .otk-entity-pill",
            )!
              .getBoundingClientRect();
          return {
            left: value.left,
            offset: (value.top + value.bottom - label.top - label.bottom) / 2,
            child: !!dt.nextElementSibling!.querySelector("button"),
          };
        })
      );
      expect(rows.some((row) => row.child)).toBe(true);
      expect(
        Math.max(...rows.map((r) => r.left)) -
          Math.min(...rows.map((r) => r.left)),
      )
        .toBeLessThanOrEqual(0.5);
      expect(
        Math.max(...rows.map((r) => r.offset)) -
          Math.min(...rows.map((r) => r.offset)),
      ).toBeLessThanOrEqual(1);
      await source.locator(".otk-tool-toggle").click();
      await expect(source.locator(".otk-native-preview")).toBeVisible();
      await expect(source).toContainText("bytes");
      await expect(
        page.locator(
          '[data-message="msg_parent"] .otk-reply-end [role="alert"]',
        ),
      ).toHaveCount(0);
      await expect(page.locator('[data-turn-path-members~="msg_idle"]'))
        .toContainText("The usage limit has been reached");
      const shell = page.locator('[data-message="msg_shell"]');
      await expect(shell).toContainText("Exited with code 7");
      await expect(shell.locator(".otk-tree-node").first()).toHaveClass(
        /is-outgoing/,
      );
      await expect(page.locator('[data-turn-path-members~="msg_shell"]'))
        .toHaveCount(0);
      const outcomeSelector = '[data-turn-path-members~="request:frm_fixture"]';
      const outcome = page.locator(outcomeSelector);
      await revealAcquired(page, outcomeSelector);
      await expect(outcome).toContainText("Question cancelled");
      const result = page.locator('.otk-messages [data-role="assistant"]')
        .filter({
          has: page.getByRole("button", {
            name: /Work log:.*Foreground result/,
          }),
        });
      const work = await openWork(result);
      const task = work.locator('[data-tool="task"]');
      await task.locator(".otk-tool-toggle").first().click();
      await expect(task.locator("strong.otk-prose-strong")).toHaveText(
        "Result",
      );
      await expect(task.locator("table")).toHaveCount(1);
      await expect(task.locator(".otk-tool-body")).not.toContainText(
        "<subagent",
      );
      const execute = work.locator('[data-tool="external"]').filter({
        hasText: "execute",
      });
      await expect(execute).toHaveClass(/is-error/);
      await expect(execute).toContainText("No such file: missing");
      const toggle = execute.locator(".otk-tool-toggle").first();
      if (await toggle.getAttribute("aria-expanded") === "false") {
        await toggle.click();
      }
      await expect(execute.locator('[data-tool="external"]')).toContainText(
        "read",
      );
      await state.product("prefs.set", { key: "toolDetails", value: false });
      await expect(execute).toBeVisible();
      await page.reload();
      await expect(failed).toBeVisible();
      await revealAcquired(page, outcomeSelector);
      await expect(outcome).toBeVisible();
    },
  );
});
