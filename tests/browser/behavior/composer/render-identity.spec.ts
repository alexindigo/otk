// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentOp, OutboxItem, ServerFrame } from "@otk/protocol";
import type { Locator, Page, WebSocketRoute } from "@playwright/test";
import { Buffer } from "node:buffer";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { attachRenderProbe } from "../../fixtures/render-probe.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { newSessionInTask } from "../../pages/crumbs.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";
import { cleanup, tabs, viewport } from "../../pages/terminal.ts";
import { browserWsDecodeHelperSource } from "../../../support/ws-frame.ts";

test.use({ profile: "revert-native", renderProbe: true });

test("composer.streamed-markdown-preserves-earlier-nodes", {
  tag: ["@composer", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Growing Markdown records",
  });
  await page.setViewportSize({ width: 1600, height: 1400 });
  const socket = await wire(page);
  await openSession(state, page, id);
  const tokens = process.env.OTK_STREAM_WITNESS_TOKENS === "1";
  const steps = [
    {
      text: "## Stable heading\n\nAn earlier paragraph.\n\n",
      shown: "An earlier paragraph.",
      kind: "table",
    },
    {
      text: "| Na",
      shown: tokens ? "| Na" : "An earlier paragraph.",
      kind: "table",
    },
    { text: "me | Value |\n", shown: "| Name | Value |", kind: "table" },
    {
      text: "| --- | --- |\n| first | one |\n",
      shown: "one",
      kind: "table",
      tail: ".otk-prose-block.is-compact-end .otk-prose-paragraph",
      replaceTail: true,
    },
    { text: "| second | two", shown: tokens ? "two" : "one", kind: "table" },
    {
      text: " more |\n",
      shown: "two more",
      kind: "table",
      tail: "tbody tr:last-child td:last-child",
    },
    { text: "| third | three |\n", shown: "three", kind: "table" },
    { text: "| fourth | four |\n", shown: "four", kind: "table" },
    { text: "\n- first list item\n", shown: "first list item", kind: "list" },
    {
      text: "- second list item",
      shown: tokens ? "second list item" : "first list item",
      kind: "list",
    },
    {
      text: " grows\n",
      shown: "second list item grows",
      kind: "list",
      tail: "li:last-child > p",
    },
    { text: "- third list item\n", shown: "third list item", kind: "list" },
    {
      text: "\n```text\nfirst code line\n",
      shown: "first code line",
      kind: "code",
    },
    {
      text: "second code line\n",
      shown: "second code line",
      kind: "code",
      tail: ".otk-code-block-body",
    },
    {
      text: "third code line\n",
      shown: "third code line",
      kind: "code",
      tail: ".otk-code-block-body",
    },
    {
      text: "```\n\nFinal paragraph.",
      shown: "Final paragraph.",
      kind: "code",
      tail: ".otk-code-block-body",
    },
  ];
  const reply = await state.queue(steps.map(({ text }) => text), "stepped");
  await prompt(page, "Stream a table, a list, and a code fence");
  const markdown = page.locator('[data-role="assistant"] .otk-text');
  const records = [];
  let released = 0;
  try {
    for (const step of steps) {
      const since = socket.received.length;
      if (released) {
        await markdown.evaluate((root, { allowed, replaceTail }) => {
          const before = [root, ...Array.from(root.querySelectorAll("*"))];
          const protectedNodes = new Set(
            before.filter((node) =>
              !allowed || !node.closest(allowed) ||
              !replaceTail && node.matches(allowed)
            ),
          );
          // Watch the ancestors as well: a replacement can detach the entire
          // Markdown tree without mutating a descendant in isolation.
          const removed = new Set<Element>();
          const removedTail = new Set<Element>();
          const all = new Set(before);
          function count(records: MutationRecord[]) {
            for (const mutation of records) {
              for (const node of Array.from(mutation.removedNodes)) {
                if (!(node instanceof Element)) {
                  continue;
                }
                for (
                  const element of [
                    node,
                    ...Array.from(node.querySelectorAll("*")),
                  ]
                ) {
                  if (protectedNodes.has(element)) removed.add(element);
                  else if (all.has(element)) removedTail.add(element);
                }
              }
            }
          }
          const observer = new MutationObserver(count);
          observer.observe(document.body, { childList: true, subtree: true });
          Object.assign(globalThis, {
            finishMarkdownBurst: () => {
              count(observer.takeRecords());
              observer.disconnect();
              return {
                removed: removed.size,
                tailRemoved: removedTail.size,
                detached: [...protectedNodes].filter((node) =>
                  !node.isConnected
                ).length,
                nodes: [...removed].slice(0, 12).map((node) =>
                  node.localName + ":" + node.className
                ),
              };
            },
          });
        }, {
          allowed: step.tail ?? "",
          replaceTail: step.replaceTail ?? false,
        });
      }
      await state.release(reply.gate);
      released++;
      await expect(markdown).toContainText(step.shown);
      await paint(page);
      if (released === 1) continue;
      const frames = socket.received.slice(since).filter((frame) =>
        frame.t === "content" && frame.sessionID === id
      ).map((frame) => (frame.event as ContentOp).op);
      const result = await page.evaluate<{
        removed: number;
        tailRemoved: number;
        detached: number;
        nodes: string[];
      }>("finishMarkdownBurst()");
      records.push({ kind: step.kind, marker: step.shown, frames, ...result });
      console.log(`stream markdown step: ${JSON.stringify(records.at(-1))}`);
    }
  } finally {
    while (released++ < steps.length) await state.release(reply.gate);
  }
  await settledNativeReply(state, id, steps.map(({ text }) => text).join(""));
  const raw = steps.map(({ text }) => text).join("");
  const live = socket.received.filter((frame) =>
    frame.t === "content" && frame.sessionID === id &&
    (frame.event as ContentOp).op === "part.blocks"
  ).map((frame) =>
    (frame.event as Extract<ContentOp, { op: "part.blocks" }>).stream
      .sourceLength
  );
  expect(live.length).toBeGreaterThan(0);
  if (!tokens) {
    expect(live.filter((end) => !end || raw[end - 1] !== "\n")).toEqual([]);
  }
  console.log(`stream markdown identity: ${JSON.stringify(records)}`);
  await info.attach("stream-markdown-mutations", {
    body: JSON.stringify(records),
    contentType: "application/json",
  });
  await page.screenshot({ path: info.outputPath("streamed-markdown.png") });
  expect(records.some(({ frames }) => frames.includes("part.blocks"))).toBe(
    true,
  );
  for (const { removed, detached, marker } of records) {
    expect.soft({ removed, detached }, marker).toEqual({
      removed: 0,
      detached: 0,
    });
  }
});

test("composer.ledger-events-preserve-other-rendered-records", {
  tag: ["@composer", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(150_000); // Fifty bursts plus native setup/teardown under parallel load.
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Busy transcript identity",
  });
  const { id: helper } = await state.native<{ id: string }>(
    "/session",
    "POST",
    {
      title: "Independent helper",
      parentID: id,
    },
  );
  await page.setViewportSize({ width: 1600, height: 1400 });
  const frames = await wire(page);
  const terminal = await terminalWire(page);
  const resolveExecutions = await attachRenderProbe(page);
  await page.addInitScript(
    `(() => { ${browserWsDecodeHelperSource()}\nglobalThis.renderWitness = (${mutationWitness})(listenWsMessages); })()`,
  );
  // Keep browser Date fixed through ledger replay and terminal events, while
  // timers and animation frames remain real for the protocol and rendering.
  await page.clock.setFixedTime(Date.now());
  await openSession(state, page, id);
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  let replyID: string | null = null;
  for (
    const [input, output] of [
      ["Read the project instructions", "The project instructions are clear."],
      ["Review the source boundaries", "The source boundaries are documented."],
    ]
  ) {
    await state.queue([output]);
    await prompt(page, input);
    await settledNativeReply(state, id, output);
    await expect(transcript.getByText(output, { exact: true })).toBeVisible();
    replyID = await transcript.locator('[data-message][data-role="assistant"]')
      .filter({ hasText: output }).getAttribute("data-message");
  }
  const providerSaw = (text: string) =>
    expect.poll(async () => {
      const { requests } = await state.observe<{ requests: unknown[] }>({
        fields: ["requests"],
      });
      return receivedPrompt(requests, text);
    }).toBe(true);

  const held = await state.queue(["The current work is complete."], "held");
  const running = "Keep checking the current work";
  await prompt(page, running);
  await providerSaw(running);
  const helperText = "Verify the source boundaries independently";
  const helperAnswer = "Independent verification complete.";
  const childWork = await state.queue([helperAnswer], "held");
  await state.native(`/session/${helper}/prompt_async`, "POST", {
    model: { providerID: "fake", modelID: "scripted" },
    parts: [{ type: "text", text: helperText }],
  });
  await providerSaw(helperText);

  const a = "Queue the next review", b = "Queue a final review after that";
  const rows = [a, b].map((text) =>
    transcript.locator("[data-message][data-role=user]").filter({
      hasText: text,
    })
  );
  await prompt(page, a);
  await expect(rows[0].getByText(/^(Waiting in|Sends when)/)).toBeVisible();
  await prompt(page, b);
  await expect(
    rows[1].getByText(/^(Waiting in|Sends when|Waiting for an earlier)/),
  )
    .toBeVisible();
  const ids = await Promise.all(
    rows.map((row) => row.getAttribute("data-message")),
  );
  const readItems = () => (frames.received.filter((frame) =>
    frame.t === "session.outbox" && frame.sessionID === id
  ).at(-1)?.items as OutboxItem[] | undefined);
  await expect.poll(() =>
    readItems()?.map((item) => item.messageID)
  ).toEqual(
    expect.arrayContaining(ids),
  );
  const fragment = await inboxFragment(page, state, frames, resolveExecutions);
  await page.evaluate(
    (target) => globalThis.renderWitness.start(target!),
    ids[1],
  );
  await state.release(childWork.gate);
  await settledNativeReply(state, helper, helperAnswer);
  const v2 = state.controller.info!.version.startsWith("2.");
  if (v2) {
    await state.native(`/session/${id}/synthetic`, "POST", {
      text: "Helper completion: no source boundary violations.",
    });
  }
  const now = await page.evaluate(() => Date.now());
  frames.fault({
    t: "digest.progress",
    values: [undefined, state.directory].map((directory) => ({
      directory,
      generation: "busy-session-digest",
      phase: "summaries",
      eligible: 20,
      completed: 5,
      queued: 15,
      chunks: 2,
      messages: 40,
      activeMs: 1500,
      started: now - 1500,
      advanced: now,
    })),
  });
  await expect(page.locator(".otk-shell-progress")).not.toContainText(
    "Indexing sessions",
  );
  // Close the native publication window before draining its notifications.
  // Native reply settlement does not imply that the browser has received the
  // helper's completion note yet. Its independent expiry must not be attributed
  // to a replayed frame; all notification DOM still belongs to the witness.
  frames.hold(() => true);
  const delivered = frames.received.slice();
  await paint(page);
  await dismissNotifications(page);
  const items = readItems()!;
  const affected = items.find(({ messageID }) => messageID === ids[1])!;
  const before = await page.evaluate(() => globalThis.renderWitness.snapshot());
  await page.screenshot({ path: info.outputPath("busy-before.png") });
  await page.evaluate(
    (target) => globalThis.renderWitness.start(target!),
    ids[1],
  );
  const burst = 12;
  for (let index = 0; index < burst; index++) {
    // Replay a full ledger snapshot, as the server does, changing one record.
    const state: OutboxItem["state"] = index % 2 === 0
      ? { phase: "waiting", reason: "consent" }
      : { phase: "waiting", reason: "earlier-prompt" };
    frames.fault({
      t: "session.outbox",
      sessionID: id,
      items: items.map((item) => item === affected ? { ...item, state } : item),
    });
    await expect(rows[1].getByText(
      index % 2 === 0
        ? /Earlier conversation not saved/
        : /Waiting for an earlier prompt/,
    )).toBeVisible();
  }
  const after = await page.evaluate(() => globalThis.renderWitness.finish());
  await page.screenshot({ path: info.outputPath("busy-after.png") });
  const updates = after.frames;
  if (!replyID) throw new Error("Missing assistant row identity");
  let matrix;
  let terminalMatrix;
  try {
    matrix = await eventMatrix(
      page,
      frames,
      delivered,
      id,
      helper,
      replyID,
      resolveExecutions,
      fragment,
    );
    // Terminal creation is an actual action, not a replacement fixture for the
    // browser's terminal owner. Keep its socket separate from the app replica.
    frames.release();
    await page.getByRole("button", { name: "Open terminal", exact: true })
      .click();
    await page.mouse.move(0, 0);
    await expect(tabs(page)).toHaveCount(1);
    await expect(viewport(page)).toBeVisible();
    await expect.poll(terminal.snapshot).toBeTruthy();
    frames.hold(() => true);
    terminalMatrix = await terminalEvents(page, terminal);
  } finally {
    terminal.release();
    frames.release();
    await cleanup(state, id);
    if (v2) await state.queue(["The notification was acknowledged."]);
    await state.queue(["The next review finished."]);
    const final = "The final review finished.";
    await state.queue([final]);
    await state.release(held.gate);
    await settledNativeReply(state, id, final);
  }
  const evidence = JSON.stringify(
    { before, updates, matrix, terminalMatrix, final: after.identity },
    null,
    2,
  );
  console.log(
    `render identity: ${
      JSON.stringify({
        before,
        updates,
        matrix,
        terminalMatrix,
        final: after.identity,
      })
    }`,
  );
  await info.attach("wire-mutations", {
    body: evidence,
    contentType: "application/json",
  });
  expect(updates.map(({ type }) => type)).toEqual(
    Array(burst).fill("session.outbox"),
  );
  expect(
    updates.flatMap(({ changes }) => changes).filter(({ outside }) => outside),
  )
    .toEqual([]);
  expect(after.identity).toEqual({
    shell: true,
    sidebar: true,
    projects: true,
    list: true,
    docks: [],
    rows: [],
  });
  for (const burst of [...matrix, ...terminalMatrix]) {
    expect.soft(burst.outside, burst.kind).toEqual([]);
    expect.soft(burst.identity, burst.kind).toEqual(after.identity);
  }
});

async function expectClockTextFits(
  text: Locator,
  frame: string,
): Promise<void> {
  await expect(text).toBeVisible();
  const geometry = await text.evaluate((element, selector) => {
    const frame = element.closest(selector);
    if (!frame) throw new Error(`Missing clock frame ${selector}`);
    const bounds = frame.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    return {
      withinFrame: text.left >= bounds.left && text.right <= bounds.right,
      lines: range.getClientRects().length,
      documentFits: document.documentElement.scrollWidth <= innerWidth,
    };
  }, frame);
  expect(geometry).toEqual({ withinFrame: true, lines: 1, documentFits: true });
}

test("composer.shell-shows-the-day-of-a-retained-reply", {
  tag: ["@composer", "@messages", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Retained reply clock",
  });
  await openSession(state, page, id);
  const reply = "This reply has a local calendar day.";
  await state.queue([reply]);
  await prompt(page, "Record a reply with a timestamp");
  await settledNativeReply(state, id, reply);
  const clock = page.locator(
    '[data-role="assistant"] .otk-message-footer time[title]:visible',
  );
  await expect(clock).toBeVisible();
  const datetime = await clock.getAttribute("datetime");
  if (!datetime) throw new Error("Missing reply timestamp");
  const followingDay = new Date(datetime);
  followingDay.setUTCHours(12, 0, 0, 0);
  followingDay.setUTCDate(followingDay.getUTCDate() + 1);
  await page.clock.setFixedTime(followingDay);
  await page.reload();

  await expect(clock).toHaveText(/^1 day ago \d{1,2}:\d{2} [AP]M$/);
  await expect(clock).toHaveAttribute("datetime", datetime);
});

test.describe("shared clock", () => {
  test.use({
    profile: "contract-visual-styles",
    renderProbe: false,
    locale: "en-US",
    timezoneId: "UTC",
  });

  for (
    const [mode, name] of [
      ["explicit", "composer.clock-tick-writes-only-clock-text"],
      ["context", "composer.clock-day-context-writes-only-clock-text"],
    ]
  ) {
    test(name, {
      tag: ["@composer", "@messages", "@isolated"],
    }, async ({ isolatedState: state, page }) => {
      await page.clock.install({ time: new Date("2026-01-10T00:00:00Z") });
      await page.clock.pauseAt(new Date("2026-01-10T23:59:59Z"));
      await page.goto(`${state.url}?scene=clock-tick&mode=${mode}`);
      await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

      const clock = page.locator('time[data-record-time="clock-tick"]');
      const datetime = "2026-01-10T12:34:00.000Z";
      await expect(clock).toBeVisible();
      await expect(clock).toHaveText("12:34 PM", { useInnerText: true });
      await expect(clock).toHaveAttribute("datetime", datetime);
      const title = await clock.getAttribute("title");
      expect(title).not.toBeNull();

      const witness = await clock.evaluateHandle((element) => {
        const text = element.firstChild;
        if (!(text instanceof Text)) throw new Error("Missing clock text node");
        const records: MutationRecord[] = [];
        const observer = new MutationObserver((batch) =>
          records.push(...batch)
        );
        observer.observe(document, {
          attributes: true,
          childList: true,
          characterData: true,
          subtree: true,
        });
        return { element, text, records, observer };
      });
      try {
        await page.clock.runFor(1000);
        await expect(clock).toBeVisible();
        await expect(clock).toHaveText("1 day ago 12:34 PM", {
          useInnerText: true,
        });
        await expect(clock).toHaveAttribute("datetime", datetime);
        expect(await clock.getAttribute("title")).toBe(title);
        const tick = await witness.evaluate(
          ({ element, text, records, observer }) => ({
            sameText: element.firstChild === text && text.isConnected,
            writes: [...records, ...observer.takeRecords()].map((record) => ({
              type: record.type,
              originalText: record.target === text,
              attribute: record.attributeName,
            })),
          }),
        );
        expect(tick).toEqual({
          sameText: true,
          writes: [{
            type: "characterData",
            originalText: true,
            attribute: null,
          }],
        });
      } finally {
        await witness.evaluate(({ observer }) => observer.disconnect());
        await witness.dispose();
      }
    });
  }

  for (const width of [1280, 600]) {
    test(`composer.long-clock-labels-fit-at-${width}`, {
      tag: ["@composer", "@messages", "@isolated"],
    }, async ({ isolatedState: state, page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${state.url}?scene=clock-tick&mode=layout`);
      await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

      const range = page.locator(".otk-record-group-time");
      const start = "Dec 10, 2025 4:25 PM";
      await expect(range).toHaveText(`${start} - Dec 11, 2025 12:05 AM`);
      await expectClockTextFits(range, ".otk-record-group-heading");
      await expect(page.locator('[data-record-time="clock-precise"]'))
        .toHaveText(/Dec 10, 2025.*4:25:31\.871 PM UTC/);

      const hoverTime = page.locator(".otk-turn-path-hover-time");
      await page.locator(".otk-turn-path-bead").hover();
      const help = page.getByRole("tooltip").locator(".otk-action-help");
      await expect(help).toContainText(start);
      await expectClockTextFits(help, '[role="tooltip"]');
      if (width === 1280) {
        await expect(hoverTime).toContainText(start);
        await expectClockTextFits(hoverTime, ".otk-transcript-viewport");
      } else {
        await expect(hoverTime).toBeHidden();
      }
    });
  }
});

const burstSize = 4;

/** Replay the server's original completing packet, not reconstructed JSON. */
async function inboxFragment(
  page: Page,
  state: TestState,
  frames: Awaited<ReturnType<typeof wire>>,
  resolveExecutions: Awaited<ReturnType<typeof attachRenderProbe>>,
) {
  const kind = "inbox.fragment";
  const name = "Task from credited Inbox";
  const tab = page.getByRole("tab", { name, exact: true });
  const tree = ".otk-project-session-tree";
  let task: { id: string } | undefined;
  // Admit the natural prefix. Once this publication is held, freeze the rest
  // of the live feed so the renderer can attribute changes to this one frame.
  frames.hold((frame) =>
    frames.held.length > 0 || frame.t === "inbox.patch" &&
      (frame.ops as Extract<ServerFrame, { t: "inbox.patch" }>["ops"])
        .some((op) => op.op === "task.upsert" && op.task.name === name)
  );
  try {
    task = await state.product("tasks.create", {
      directory: state.directory,
      name,
    });
    await expect.poll(() => frames.held.length).toBeGreaterThan(0);
    await expect(tab).toHaveCount(0);
    await paint(page);
    await page.evaluate(
      (tree) => globalThis.renderWitness.start([".otk-task-strip", tree]),
      tree,
    );
    const sent = frames.sent.length;
    const previous = frames.sent.filter(({ frame }) =>
      frame.t === "inbox.applied"
    ).at(-1)?.frame.credit as number | undefined;
    // Keep all later logical frames held, even if this was the only one queued.
    frames.hold(() => true);
    const [publication] = frames.held.splice(0, 1);
    publication.deliver();
    await expect(tab).toBeVisible();
    await expect(
      page.locator(tree).getByRole("heading", { name, exact: true, level: 3 }),
    ).toBeVisible();
    await paint(page);
    const result = await page.evaluate(() => globalThis.renderWitness.finish());
    expect(result.frames.map(({ type }) => type)).toEqual([kind]);
    const [frame] = result.frames;
    expect(frame.credit).toBe((previous ?? 0) + 1);
    await expect.poll(() =>
      frames.sent.slice(sent).some(({ frame: reply }) =>
        reply.t === "inbox.applied" && reply.credit === frame.credit
      )
    ).toBe(true);
    return {
      kind,
      identity: result.identity,
      owned: frame.changes.filter(({ outside }) => !outside),
      outside: frame.changes.filter(({ outside }) => outside),
      writes: [frame.writes],
      executions: [await resolveExecutions(frame.execution)],
    };
  } finally {
    frames.release();
    if (task) {
      await state.product("tasks.close", { id: task.id });
      await expect(tab).toHaveCount(0);
      await paint(page);
    }
  }
}

/** Replay JSON against the actual socket. A fresh object is not a new record. */
async function eventMatrix(
  page: Page,
  wire: Awaited<ReturnType<typeof import("../../fixtures/wire.ts").wire>>,
  delivered: readonly Frame[],
  id: string,
  helper: string,
  messageID: string,
  resolveExecutions: Awaited<ReturnType<typeof attachRenderProbe>>,
  fragment: Awaited<ReturnType<typeof inboxFragment>>,
) {
  const now = await page.evaluate(() => Date.now());
  function captured<K extends ServerFrame["t"]>(kind: K) {
    return delivered.filter((frame) => frame.t === kind) as unknown as Extract<
      ServerFrame,
      { t: K }
    >[];
  }
  const suites: {
    kind: string;
    next(i: number): Frame;
    owned?: string[];
    shown?(i: number): Promise<void>;
    notices?: boolean;
    quiet?: boolean;
  }[] = [];
  const add = (
    kind: string,
    next: (i: number) => Exclude<ServerFrame, { t: "session.outbox" }> & {
      sessionID?: string;
    },
    owned?: string[],
    shown?: (i: number) => Promise<void>,
    notices?: boolean,
    quiet?: boolean,
  ) =>
    suites.push({
      kind,
      next: (i) => ({ ...next(i) }),
      owned,
      shown,
      notices,
      quiet,
    });

  const index = captured("index.snapshot").at(-1)!;
  const indexPatches = captured("index.patch");
  let indexRev = Math.max(index.rev, ...indexPatches.map(({ rev }) => rev));
  const entries = new Map(index.entries.map((entry) => [entry.id, entry]));
  for (const { rev, ops } of indexPatches) {
    if (rev <= index.rev) continue;
    for (const op of ops) {
      if (op.op === "upsert") entries.set(op.entry.id, op.entry);
      else if (op.op === "remove" || op.op === "evict") entries.delete(op.id);
    }
  }
  const entry = entries.get(helper)!;
  if (!entry) throw new Error("Missing helper index entry");
  let publishedEntry = entry;
  add("index.patch", (i) => {
    publishedEntry = { ...entry, title: `Helper ${i}` };
    return {
      t: "index.patch",
      from: indexRev,
      rev: ++indexRev,
      ops: [{ op: "upsert", entry: publishedEntry }],
    };
  }, [
    `[data-session="${helper}"]`,
    `[data-task-member="${helper}"]`,
    `[data-subagent="${helper}"]`,
  ]);
  // A newer, accepted index patch carrying the exact published content is
  // not equivalent to merely rejecting an outdated transport frame.
  add(
    "index.patch:same-content",
    () => ({
      t: "index.patch",
      from: indexRev,
      rev: ++indexRev,
      ops: [{ op: "upsert", entry: structuredClone(publishedEntry) }],
    }),
    [],
    undefined,
    false,
    true,
  );
  add("index.snapshot", (i) => ({
    ...index,
    epoch: undefined,
    rev: ++indexRev,
    entries: [...entries.values()].map((value) =>
      value.id === helper
        ? { ...value, title: `Helper resnapshot ${i}` }
        : value
    ),
  }), [
    `[data-session="${helper}"]`,
    `[data-task-member="${helper}"]`,
    `[data-subagent="${helper}"]`,
  ]);

  const inbox = captured("inbox.snapshot").at(-1)!;
  let inboxRev = Math.max(
    inbox.revision,
    ...captured("inbox.patch").map(({ revision }) => revision),
  );
  add("inbox.patch", (i) => {
    currentInbox.seen[helper] = 1 + i;
    return {
      t: "inbox.patch",
      generation: inbox.generation,
      from: inboxRev,
      revision: ++inboxRev,
      ops: [{ op: "seen", sessionID: helper, time: 1 + i }],
    };
  });
  add(
    "inbox.patch:same-content",
    () => ({
      t: "inbox.patch",
      generation: inbox.generation,
      from: inboxRev,
      revision: ++inboxRev,
      ops: [{ op: "seen", sessionID: helper, time: currentInbox.seen[helper] }],
    }),
    [],
    undefined,
    false,
    true,
  );
  const summary = captured("inbox.summaries").at(-1);
  let summaryRev = summary?.revision ?? inbox.summaryRevision ?? 0;
  const value =
    (summary?.summaries.length
      ? summary.summaries
      : Object.values(inbox.inbox.summaries ?? {}))[0];
  if (!value) throw new Error("Missing project summary");
  add("inbox.summaries", (i) => {
    const summary = { ...value, lastActivity: 1 + i };
    (currentInbox.summaries ??= {})[value.directory] = summary;
    return {
      t: "inbox.summaries",
      generation: inbox.generation,
      from: summaryRev,
      revision: ++summaryRev,
      summaries: [summary],
    };
  });

  const latest = <K extends ServerFrame["t"]>(kind: K) => {
    const frame = captured(kind).at(-1);
    if (!frame) throw new Error(`Missing ${kind} specimen`);
    return frame;
  };
  const replay = <
    K extends Exclude<ServerFrame["t"], "session.outbox" | "plugins.controls">,
  >(
    kind: K,
  ) => add(kind, () => latest(kind));
  // Warm duplicates and receipts whose lease has already retired are
  // legitimate wire input. They must not reopen views or replace live rows.
  for (
    const kind of [
      "welcome",
      "view.ready",
      "inbox.selectedEntity",
      "load.chunk",
      "prefs",
      "request.accepted",
      "request.progress",
      "request.result",
    ] as const
  ) replay(kind);
  // An idle fixture may never have had an active lamp during its startup.
  add("inbox.lamps", () =>
    captured("inbox.lamps").at(-1) ?? {
      t: "inbox.lamps",
      epoch: inbox.epoch ?? 0,
      generation: inbox.generation,
      entityRevision: inbox.entityRevision ?? 0,
      entities: {
        [`project:${entry.directory}`]: {
          kind: "project",
          id: entry.directory,
          state: "working",
          previous: "none",
          counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
        },
      },
    });

  // A receipt for a still-live RPC may legitimately change the UI. Use a
  // captured terminal result to prove that this request was already retired.
  const { ref } = latest("request.result");
  expect(
    captured("request.accepted").some((event) =>
      event.ref.id === ref.id && event.ref.key === ref.key
    ),
  ).toBe(true);
  const problem = {
    code: "busy-witness",
    retry: "none",
    diagnosticID: "busy-witness",
  } as const;
  add(
    "request.rejected",
    () => ({ t: "request.rejected", ref, error: problem }),
  );
  const errors = '[data-note][data-kind="error"]';
  add(
    "error",
    (i) => ({ t: "error", code: "busy-witness", message: `Read problem ${i}` }),
    [errors],
    (i) =>
      expect(page.locator(errors).filter({ hasText: `Read problem ${i}` }))
        .toHaveCount(1),
    true,
  );
  add("transcript.resume", () => ({ t: "transcript.resume", sessionID: id }));
  add(
    "transcript.invalidated",
    (i) => ({
      t: "transcript.invalidated",
      sessionID: helper,
      version: { generation: 1, revision: i + 1 },
    }),
  );
  const listing = page.getByRole("navigation", { name: "Project sessions" });
  const loadingSlot = ".otk-project-sessions > .otk-session-loading-slot";
  const listStatus = page.locator(`${loadingSlot} [role="status"]`);
  // B1 (2.320): bootstrap.complete triggers background sessions.list
  // revalidation while last-good rows stay painted without mounting
  // .otk-session-loading-row or flipping aria-busy to true.
  let sendsBeforeBootstrap = wire.sent.length;
  add(
    "bootstrap.complete",
    () => {
      sendsBeforeBootstrap = wire.sent.length;
      return { t: "bootstrap.complete" };
    },
    [],
    async () => {
      await expect.poll(() =>
        wire.sent.slice(sendsBeforeBootstrap).filter(({ frame }) =>
          frame.method === "sessions.list"
        ).map(({ frame }) => frame.params?.directory)
      ).toContain(await listing.getAttribute("data-session-project"));
      await expect(listStatus).toHaveCount(0);
    },
  );
  add(
    "approval.activity",
    () => ({ t: "approval.activity", sessions: [helper] }),
  );
  const approvals = captured("approvals").at(-1)?.approvals;
  add(
    "approvals",
    (i) => ({
      t: "approvals",
      approvals: {
        ...approvals,
        enabled: approvals?.enabled ?? [],
        revision: (approvals?.revision ?? 0) + i + 1,
      },
    }),
  );
  add("forms.pending", () => ({ t: "forms.pending", requests: [] }));
  add(
    "harness",
    () => ({
      t: "harness",
      state: "connected",
      target: latest("welcome").roster?.instances.find(({ id }) =>
        id === latest("welcome").roster?.default
      ),
    }),
  );
  add(
    "providers.changed",
    () => ({ t: "providers.changed", instance: "busy-witness-nonvisible" }),
  );
  add(
    "frecency.patch",
    (i) => ({
      t: "frecency.patch",
      directory: entry.directory,
      revision: i + 1,
      upsert: [],
      remove: [],
    }),
  );
  add(
    "projects.order",
    (i) => ({
      t: "projects.order",
      projects: captured("projects.order").at(-1)?.projects ?? [],
      revision: (captured("projects.order").at(-1)?.revision ?? 0) + i + 1,
    }),
  );
  add(
    "programs",
    (i) => ({
      ...(captured("programs").at(-1) ??
        { t: "programs", auto: false, programs: [], members: {} }),
      revision: (captured("programs").at(-1)?.revision ?? 0) + i + 1,
    }),
  );
  const conflicts = '[data-note][data-kind="conflict"]';
  add("signing", function signingFrame(i) {
    const current = captured("signing").at(-1);
    return {
      t: "signing",
      revision: (current?.revision ?? 0) + i + 1,
      installation: current?.installation ?? { id: "isolated-render-test" },
      sources: [],
      keys: [],
      pool: [],
      policy: [],
    };
  });
  add("signing.conflict", function signingConflict() {
    return {
      t: "signing.conflict",
      survivor: "surviving-project",
      retired: "retired-project",
      kept: "inherit",
      discarded: { holderID: "isolated-render-test", fingerprint: "test-key" },
    };
  });
  add("targets", function targetsFrame(i) {
    const current = captured("targets").at(-1);
    return {
      t: "targets",
      revision: (current?.revision ?? 0) + i + 1,
      targets: [],
      grants: [],
      providers: current?.providers ?? [],
      forks: [],
    };
  });
  add("plugins.snapshot", function pluginCatalog(i) {
    return {
      t: "plugins.snapshot",
      revision: i + 1,
      userPluginsAllowed: false,
      plugins: [],
    };
  }, [".otk-composer-plugin-slot"]);
  add("plugins.controls", function pluginControls(i) {
    return {
      t: "plugins.controls",
      sessionID: id,
      catalogRevision: i + 1,
      controls: [],
    };
  }, [".otk-composer-plugin-slot"]);
  add(
    "execution.conflict",
    (i) => ({
      t: "execution.conflict",
      survivor: "unopened-program",
      survivorName: `Retained project ${i}`,
      retired: "other-program",
      directory: `${entry.directory}/not-in-view`,
      kept: { mode: "host" },
      discarded: { mode: "inherit" },
    }),
    [conflicts],
    (i) =>
      expect(
        page.locator(conflicts).filter({ hasText: `Retained project ${i}` }),
      ).toHaveCount(1),
    true,
  );
  add(
    "inbox.opened",
    () => ({
      t: "inbox.opened",
      generation: inbox.generation,
      echoes: [{ sessionID: helper, request: ref }],
    }),
  );
  add(
    "inbox.settlement",
    (i) => ({
      t: "inbox.settlement",
      generation: inbox.generation,
      values: [],
      revision: (captured("inbox.settlement").at(-1)?.revision ?? 0) + i + 1,
    }),
  );
  const notice = '[data-note="storage/local"]';
  add(
    "storage",
    (i) => ({
      t: "storage",
      state: {
        degraded: true,
        gap: i + 1,
        problem: "io",
        failure: {
          ...problem,
          facts: { reason: `Storage observation ${i}` },
        },
      },
    }),
    [notice],
    (i) =>
      expect(page.locator(notice)).toContainText(`Storage observation ${i}`),
    true,
  );
  for (const kind of ["catalog.snapshot", "catalog.chunk"] as const) {
    replay(kind);
  }
  add(
    "sessions.changed",
    () => ({
      t: "sessions.changed",
      directory: `${entry.directory}/not-in-view`,
    }),
  );
  add(
    "file.roots.changed",
    (i) => ({
      t: "file.roots.changed",
      scope: "session",
      scopeID: helper,
      path: `${entry.directory}/not-in-view-${i}`,
    }),
  );

  add("digest.progress", (i) => ({
    t: "digest.progress",
    values: [undefined, entry.directory].map((directory) => ({
      directory,
      generation: "busy-session-digest",
      phase: "summaries",
      eligible: 20,
      completed: 6 + i,
      queued: 14 - i,
      chunks: 2,
      messages: 40,
      activeMs: 1500,
      started: now - 1500,
      advanced: now + i,
    })),
  }));
  add("ping", () => ({ t: "ping" }));
  add("pong", (i) => ({ t: "pong", id: i + 1 }));

  const content = captured("content").filter((frame) => frame.sessionID === id)
    .reverse();
  const clock = content.find((frame) => !!frame.clock)?.clock;
  if (!clock) throw new Error("Missing content clock");
  let sequence = clock.seq;
  const sendContent = (
    event: ContentOp,
  ): Extract<ServerFrame, { t: "content" }> => ({
    t: "content",
    sessionID: id,
    clock: { ...clock, seq: ++sequence },
    event,
  });
  const message = content.find((frame) =>
    frame.event.op === "message.upsert" && frame.event.message.id === messageID
  )?.event;
  if (
    message?.op !== "message.upsert" || message.message.role !== "assistant"
  ) throw new Error(`Missing assistant message frame for ${messageID}`);
  const original = message.message;
  const owner = [`[data-message="${messageID}"]`];
  add(
    "content:message.upsert",
    (i) => sendContent({ ...message, message: { ...original, cost: 1 + i } }),
    owner,
  );
  const part = content.find((frame) =>
    frame.event.op === "part.upsert" && frame.event.messageID === messageID &&
    frame.event.part.kind === "text"
  )?.event;
  if (part?.op !== "part.upsert" || part.part.kind !== "text") {
    throw new Error("Missing text part frame");
  }
  const text = part.part;
  add(
    "content:part.upsert",
    (i) =>
      sendContent({
        ...part,
        part: {
          ...text,
          stream: undefined,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: `Identity probe ${i}` }],
          }],
        },
      }),
    owner,
    (i) => expect(page.locator(owner[0])).toContainText(`Identity probe ${i}`),
  );
  // Re-advertise the same complete inbox. This exercises the baseline
  // reducer without rolling the replica back to the initial attachment.
  let baselineRevision = inbox.revision;
  const currentInbox = structuredClone(inbox.inbox);
  for (const patch of captured("inbox.patch")) {
    if (
      patch.generation !== inbox.generation || patch.from !== baselineRevision
    ) continue;
    baselineRevision = patch.revision;
    for (const op of patch.ops) {
      switch (op.op) {
        case "entity.upsert":
          (currentInbox.entities ??= {})[`${op.value.kind}:${op.value.id}`] =
            op.value;
          break;
        case "entity.remove":
          delete currentInbox.entities?.[op.key];
          break;
        case "project.upsert":
          currentInbox.projects = [
            ...currentInbox.projects.filter(({ directory }) =>
              directory !== op.project.directory
            ),
            op.project,
          ];
          break;
        case "project.remove":
          currentInbox.projects = currentInbox.projects.filter((
            { directory },
          ) => directory !== op.directory);
          break;
        case "task.upsert":
          currentInbox.tasks = [
            ...currentInbox.tasks.filter(({ id }) => id !== op.task.id),
            op.task,
          ];
          break;
        case "task.remove":
          currentInbox.tasks = currentInbox.tasks.filter(({ id }) =>
            id !== op.id
          );
          break;
        case "seen":
          currentInbox.seen[op.sessionID] = op.time;
          break;
        case "finish":
          currentInbox.finishes[op.sessionID] = op.time;
          break;
        case "supervision":
          if (op.value) {
            (currentInbox.supervision ??= {})[op.sessionID] = op.value;
          } else delete currentInbox.supervision?.[op.sessionID];
          break;
        case "templates":
          currentInbox.pathTemplates = op.values;
          break;
        case "discovery":
          currentInbox.discovered = op.directories;
          currentInbox.discoveryFailure = op.failure;
          break;
      }
    }
  }
  for (const patch of captured("inbox.summaries")) {
    for (const summary of patch.summaries) {
      (currentInbox.summaries ??= {})[summary.directory] = summary;
    }
    for (const directory of patch.remove ?? []) {
      delete currentInbox.summaries?.[directory];
    }
  }
  const helperEntity = currentInbox.entities?.[`session:${helper}`];
  if (!helperEntity) throw new Error("Missing helper entity in inbox");
  const helperRows = [
    `[data-session="${helper}"]`,
    `[data-subagent="${helper}"]`,
    `[data-overflow-key="${helper}"]`,
  ];
  const entityRevision = Math.max(
    inbox.entityRevision ?? 0,
    ...captured("inbox.patch").map((patch) => patch.entityRevision ?? 0),
  );
  add("inbox.patch:helper", (i) => {
    const value = { ...helperEntity, terminal: now - (i + 1) * 60_000 };
    currentInbox.entities![`session:${helper}`] = value;
    return {
      t: "inbox.patch",
      generation: inbox.generation,
      from: inboxRev,
      revision: ++inboxRev,
      entityRevision: entityRevision + i + 1,
      ops: [{ op: "entity.upsert", value }],
    };
  }, helperRows);
  add(
    "inbox.snapshot",
    () => ({
      ...inbox,
      epoch: latest("view.ready").epoch,
      revision: ++inboxRev,
      summaryRevision: summaryRev,
      entityRevision: entityRevision + burstSize,
      inbox: currentInbox,
    }),
  );

  const adapterItems = captured("adapters").at(-1)?.items ?? [];
  // Change a saved adapter choice while Settings is closed. The running
  // adapters stay unchanged until restart, so no transcript nodes are owned.
  add("adapters", function adaptersFrame(i) {
    return {
      t: "adapters",
      items: [...adapterItems, {
        kind: "busy-witness-adapter",
        label: "Render witness adapter",
        description: "Exercises saved adapter settings.",
        enabled: i % 2 === 0,
        applied: false,
        locked: false,
      }],
    };
  });

  add(
    "content.head",
    (i) => ({
      t: "content.head",
      sessionID: helper,
      clock: { epoch: "witness", seq: i + 1 },
      updatedAt: now + i,
    }),
    undefined,
    undefined,
    undefined,
    true,
  );

  const expected = {
    "session.outbox": true,
    "index.patch": true,
    "index.snapshot": true,
    "inbox.fragment": true,
    "inbox.patch": true,
    "inbox.selectedEntity": true,
    "inbox.lamps": true,
    "inbox.snapshot": true,
    "inbox.summaries": true,
    "inbox.opened": true,
    "inbox.settlement": true,
    "digest.progress": true,
    "content": true,
    "content.head": true,
    "welcome": true,
    "view.ready": true,
    "load.chunk": true,
    "prefs": true,
    "request.accepted": true,
    "request.progress": true,
    "request.result": true,
    "request.rejected": true,
    "error": true,
    "transcript.resume": true,
    "transcript.invalidated": true,
    "bootstrap.complete": true,
    "approval.activity": true,
    "approvals": true,
    "forms.pending": true,
    "harness": true,
    "providers.changed": true,
    "frecency.patch": true,
    "projects.order": true,
    "programs": true,
    "adapters": true,
    "execution.conflict": true,
    "signing": true,
    "signing.conflict": true,
    "targets": true,
    "file.roots.changed": true,
    "plugins.snapshot": true,
    "plugins.controls": true,
    "storage": true,
    "catalog.snapshot": true,
    "catalog.chunk": true,
    "sessions.changed": true,
    "ping": true,
    "pong": true,
  } satisfies Record<ServerFrame["t"], true>;
  expect(
    [
      ...new Set([
        "session.outbox",
        fragment.kind,
        ...suites.map(({ kind }) => kind.split(":")[0]),
      ]),
    ].sort(),
  ).toEqual(Object.keys(expected).sort());

  const results = [fragment];
  for (const suite of suites) {
    // Keep the notification burst within a page. A legitimate pagination
    // change is not a render-identity regression in an unrelated record.
    if (suite.notices) {
      await dismissNotifications(page);
    }
    const size = suite.notices ? 2 : burstSize;
    await page.evaluate(
      (owned) => globalThis.renderWitness.start(owned),
      suite.owned ?? [],
    );
    for (let i = 0; i < size; i++) {
      const frame = suite.next(i);
      wire.fault(frame);
      await page.waitForFunction(
        (count) => globalThis.renderWitness.snapshot().frames.length === count,
        i + 1,
      );
      await suite.shown?.(i);
      await paint(page);
    }
    const result = await page.evaluate(() => globalThis.renderWitness.finish());
    const executions = await Promise.all(
      result.frames.map(({ execution }) => resolveExecutions(execution)),
    );
    if (suite.quiet) {
      for (let i = 0; i < executions.length; i++) {
        expect.soft(executions[i], `${suite.kind} event ${i + 1}: graph`)
          .toEqual([]);
        expect.soft(
          result.frames[i].writes,
          `${suite.kind} event ${i + 1}: DOM`,
        ).toEqual([]);
      }
    }
    const wireKind = suite.kind.startsWith("content:")
      ? suite.kind
      : suite.kind.split(":")[0];
    expect(result.frames.map(({ type }) => type)).toEqual(
      Array(size).fill(wireKind),
    );
    results.push({
      kind: suite.kind,
      identity: result.identity,
      owned: result.frames.flatMap(({ changes }) =>
        changes.filter(({ outside }) => !outside)
      ),
      outside: result.frames.flatMap(({ changes }) =>
        changes.filter(({ outside }) => outside)
      ),
      writes: result.frames.map(({ writes }) => writes),
      executions,
    });
    console.log(
      `render identity ${suite.kind}: ${JSON.stringify(results.at(-1))}`,
    );
  }
  return results;
}

async function dismissNotifications(page: Page) {
  const dismiss = page.getByRole("button", {
    name: "Dismiss notification",
    exact: true,
  });
  while (await dismiss.count()) await dismiss.first().click();
  // Move off tooltip anchors before attributing mutations to the wire.
  await page.mouse.move(0, 0);
  await paint(page);
}

type PTYCheckpoint =
  & { t: "snapshot"; ch: number; cols: number; rows: number }
  & Record<string, unknown>;

/** Only hold natural traffic after the live terminal has a real checkpoint. */
async function terminalWire(page: Page) {
  let browser: WebSocketRoute | undefined;
  let snapshot: PTYCheckpoint | undefined;
  let hold = false;
  const held: (string | Buffer)[] = [];
  await page.routeWebSocket("**/api/terminal", (client) => {
    browser = client;
    const server = client.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string") {
        const frame = JSON.parse(message);
        if (frame.t === "snapshot") snapshot = frame;
      }
      if (hold) held.push(message);
      else client.send(message);
    });
  });
  return {
    snapshot: () => snapshot,
    hold() {
      hold = true;
    },
    release() {
      hold = false;
      for (const message of held.splice(0)) browser?.send(message);
    },
    send(value: object | Buffer) {
      if (!browser) throw new Error("Missing active PTY socket");
      browser.send(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    },
  };
}

async function terminalEvents(
  page: Page,
  terminal: Awaited<ReturnType<typeof terminalWire>>,
) {
  terminal.hold();
  const snapshot = terminal.snapshot()!;
  const { ch, cols, rows } = snapshot;
  const cases = {
    ping: () => ({ t: "ping" }),
    pong: () => ({ t: "pong" }),
    snapshot: () => snapshot,
    resized: () => ({ t: "resized", ch, cols, rows }),
    meta: (i: number) => ({ t: "meta", ch, title: `Render shell ${i}` }),
    binary: (i: number) => {
      const data = Buffer.from(`\0\0\0\0\r\nrender-shell-${i}`);
      data.writeUInt32BE(ch);
      return data;
    },
    "resize-ack": () => ({ t: "resize-ack", ch, cols, rows }),
    "interaction-error": () => ({ t: "interaction-error", ch }),
    // Late channel teardown receipts are ignored if their channel has retired.
    exited: () => ({ t: "exited", ch: 0, exitCode: 0 }),
    error: () => ({ t: "error", ch: 0, code: "fixture" }),
    detached: () => ({ t: "detached", ch: 0, reason: "terminated" }),
    gone: () => ({ t: "gone" }),
  };
  const results = [];
  for (const [name, frame] of Object.entries(cases)) {
    const kind = `terminal:${name}`;
    await page.evaluate(() =>
      globalThis.renderWitness.start([".otk-terminal"])
    );
    for (let i = 0; i < burstSize; i++) {
      terminal.send(frame(i));
      await page.waitForFunction(
        (count) => globalThis.renderWitness.snapshot().frames.length === count,
        i + 1,
      );
      if (name === "binary") {
        await expect(viewport(page)).toHaveAttribute(
          "aria-label",
          new RegExp(`render-shell-${i}`),
        );
      }
      await paint(page);
    }
    const result = await page.evaluate(() => globalThis.renderWitness.finish());
    expect(result.frames.map(({ type }) => type)).toEqual(
      Array(burstSize).fill(kind),
    );
    results.push({
      kind,
      identity: result.identity,
      outside: result.frames.flatMap(({ changes }) =>
        changes.filter(({ outside }) => outside)
      ),
    });
  }
  return results;
}

function paint(page: Page) {
  return page.evaluate(() =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
  );
}

test("composer.draft-retains-focus-across-live-updates", {
  tag: ["@composer", "@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Draft focus seed",
  });
  await state.product("tasks.create", {
    directory: state.directory,
    name: "Focus task",
    sessions: [id],
  });
  const socket = await wire(page);
  await openSession(state, page, id);
  await newSessionInTask(page).click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  const input = promptBox(page);
  const textboxTop = () =>
    input.evaluate((field) => field.getBoundingClientRect().top);
  const originalTop = await textboxTop();
  await input.focus();
  await input.fill("Keep focus across live updates");
  const handle = await input.elementHandle();

  // Push roster, program, and catalog snapshot updates while user is typing in draft.
  const programs = socket.received.filter((f) => f.t === "programs").at(-1) as
    | Extract<ServerFrame, { t: "programs" }>
    | undefined;
  if (programs) {
    socket.fault({ ...programs, revision: programs.revision + 1 });
  }
  socket.fault({
    t: "harness",
    state: "connected",
    target: {
      id: "draft-extra-witness",
      kind: "witness-secondary",
      adapterKind: "witness-secondary",
      label: "Witness Adapter",
      displayName: "Witness Adapter",
      version: "1",
      status: "connected",
      capabilities: ["prompt", "models", "catalogs"],
    },
  });
  socket.fault({
    t: "catalog.snapshot",
    catalog: {
      directory: state.directory,
      instance: "draft-extra-witness",
      generation: "gen-1",
      revision: 1,
      paths: { style: "posix", separator: "/" },
      values: {},
    },
  });
  await paint(page);
  expect(await input.evaluate((now, before) => now === before, handle))
    .toBe(true);
  await expect(input).toBeFocused();
  await expectPrompt(input, "Keep focus across live updates");
  expect(Math.abs(await textboxTop() - originalTop)).toBeLessThan(1);
});

declare global {
  // Installed before the app attaches its WebSocket message handler.
  var renderWitness: ReturnType<typeof mutationWitness>;
}

function mutationWitness(
  listen: (socket: EventTarget, onRaw: (raw: string) => void) => void,
) {
  const shell = ".otk-app";
  const sidebar = ".otk-right-panel";
  const projects = ".otk-project-inbox";
  const list = '[aria-label="Transcript messages"]';
  const row = `${list} > [data-virtual-key]`;
  const docks = [".otk-composer-dock", ".otk-session-docks"];
  type Change = {
    scope: string;
    node: string;
    added: number;
    removed: number;
    outside: boolean;
  };
  type Wire = {
    type: string;
    credit?: number;
    changes: Change[];
    execution: Record<string, number>;
    writes: { outside: boolean; kind: string; name: string | null }[];
  };
  let current: Wire | undefined;
  let observer: MutationObserver | undefined;
  let owned: WeakSet<Node>;
  let scopes: string[];
  let anchors: ReturnType<typeof roots>;
  const frames: Wire[] = [];
  function roots() {
    return {
      shell: document.querySelector(shell),
      sidebar: document.querySelector(sidebar),
      projects: document.querySelector(projects),
      list: document.querySelector(list),
      docks: docks.map((selector) => document.querySelector(selector)),
      rows: Array.from(document.querySelectorAll(row)),
    };
  }
  function elements(nodes: NodeList) {
    return Array.from(nodes).flatMap((node) =>
      node instanceof Element
        ? [node, ...Array.from(node.querySelectorAll("*"))]
        : []
    );
  }
  function record(records: MutationRecord[]) {
    const wire = current;
    if (!wire) return;
    for (const mutation of records) {
      const target = mutation.target instanceof Element
        ? mutation.target
        : mutation.target.parentElement ?? mutation.target;
      wire.writes.push({
        outside: !owns(target),
        kind: mutation.type,
        name: mutation.attributeName,
      });
    }
    // Removed parents still own their descendants. Record ownership before
    // counting nested removals, which may target an already detached node.
    for (const mutation of records) {
      if (!owns(mutation.target)) {
        continue;
      }
      for (const node of Array.from(mutation.addedNodes)) {
        owned.add(node);
        if (node instanceof Element) {
          for (const child of Array.from(node.querySelectorAll("*"))) {
            owned.add(child);
          }
        }
      }
    }
    for (const mutation of records) {
      if (!(mutation.target instanceof Element)) continue;
      const node = mutation.target;
      const owner = node.closest("[data-message]");
      const removed = elements(mutation.removedNodes);
      const added = elements(mutation.addedNodes);
      const location = {
        scope: owner?.getAttribute("data-message") ??
          (node.closest(list)
            ? "transcript"
            : node.closest(sidebar)
            ? "sidebar"
            : node.tagName),
        node: [node, node.parentElement, node.parentElement?.parentElement]
          .map((element) => element?.getAttribute("class") || element?.tagName)
          .join(" < "),
      };
      const isOwned = (element: Element) => owns(node) || owns(element);
      for (const outside of [true, false]) {
        const addedCount = added.filter((element) =>
          isOwned(element) !== outside
        ).length;
        const removedCount = removed.filter((element) =>
          isOwned(element) !== outside
        ).length;
        if (addedCount || removedCount) {
          wire.changes.push({
            ...location,
            outside,
            added: addedCount,
            removed: removedCount,
          });
        }
      }
    }
  }
  const Socket = globalThis.WebSocket;
  globalThis.WebSocket = class extends Socket {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      const terminal = this.url.endsWith("/terminal");
      const handleFrame = (
        { t, event, last, inboxCredit }: {
          t: string;
          event?: { op: string };
          last?: boolean;
          inboxCredit?: number;
        },
      ) => {
        if (!observer) return;
        // Reduction belongs to the completing fragment, never its prefix.
        if (!terminal && t === "inbox.fragment" && !last) return;
        record(observer.takeRecords());
        if (current) {
          current.execution = globalThis.otkRenderProbe?.drain() ?? {};
        } else globalThis.otkRenderProbe?.start();
        current = {
          type: terminal
            ? `terminal:${t}`
            : t === "content"
            ? `content:${event!.op}`
            : t,
          ...(!terminal && t === "inbox.fragment" && { credit: inboxCredit }),
          changes: [],
          execution: {},
          writes: [],
        };
        frames.push(current);
      };
      if (terminal) {
        this.addEventListener("message", ({ data }) => {
          handleFrame(
            typeof data === "string" ? JSON.parse(data) : { t: "binary" },
          );
        });
      } else if (this.url.endsWith("/ws")) {
        listen(this, (raw) => handleFrame(JSON.parse(raw)));
      }
    }
  };
  function owns(node: Node) {
    return owned.has(node) ||
      node instanceof Element && scopes.some((scope) => node.closest(scope));
  }
  function snapshot() {
    record(observer?.takeRecords() ?? []);
    const now = roots();
    return {
      frames,
      identity: {
        shell: anchors.shell === now.shell,
        sidebar: anchors.sidebar === now.sidebar,
        projects: anchors.projects === now.projects,
        list: anchors.list === now.list,
        docks: docks.filter((_, i) => anchors.docks[i] !== now.docks[i]),
        rows: anchors.rows.filter((node) => !now.rows.includes(node))
          .map((node) => node.getAttribute("data-virtual-key")),
      },
    };
  }
  return {
    start(message: string | string[]) {
      observer?.disconnect();
      current = undefined;
      frames.length = 0;
      anchors = roots();
      scopes = typeof message === "string"
        ? [`[data-message="${CSS.escape(message)}"]`]
        : message;
      const targets = scopes.flatMap((scope) =>
        Array.from(document.querySelectorAll(scope))
      );
      if (
        (typeof message === "string" && !targets.length) || !anchors.shell ||
        !anchors.sidebar || !anchors.projects || !anchors.list ||
        anchors.docks.some((node) => !node) || anchors.rows.length < 5 ||
        !document.querySelector(
          ".otk-overflow-measure [data-overflow-key], .otk-overflow-measure > span > *",
        )
      ) {
        throw new Error(
          `Busy transcript roots not mounted: ${anchors.rows.length} rows`,
        );
      }
      owned = new WeakSet(
        targets.flatMap((
          target,
        ) => [target, ...Array.from(target.querySelectorAll("*"))]),
      );
      observer = new MutationObserver(record);
      observer.observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    },
    snapshot,
    finish() {
      const result = snapshot();
      if (current) current.execution = globalThis.otkRenderProbe?.stop() ?? {};
      observer?.disconnect();
      observer = undefined;
      return result;
    },
  };
}
