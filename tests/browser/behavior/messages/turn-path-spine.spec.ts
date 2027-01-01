// SPDX-License-Identifier: LGPL-3.0-only
import type { Locator, Page } from "@playwright/test";
import type {
  Activity,
  AssistantMessage,
  ContentClock,
  IndexEntry,
  IndexOp,
  Message,
  MessagePage,
  Part,
  QuestionTurnBoundary,
  ToolCall,
  UsageSummary,
} from "@otk/protocol";
import { expect, test } from "../../fixtures/evidence.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import {
  prompt,
  revealAcquired,
  scrollTranscript,
  settledNativeReply,
  toolScript,
  workPanel,
} from "../../pages/transcript.ts";

const prose = "The Variant C turn path rendered cleanly.";

function foldedPagingMessages(sessionID: string): Message[] {
  const base = Date.now();
  // These admitted but nonrenderable rows put even the fold's first source
  // beyond the source watermark, so the request needs the geometric edge.
  const suppressed: Message[] = Array.from({ length: 25 }, (_, index) => ({
    id: `prefetch-suppressed-${index}`,
    sessionID,
    role: "user",
    time: { created: base - (25 - index) * 100 },
    parts: [],
  }));
  const silent: AssistantMessage[] = Array.from({ length: 15 }, (_, index) => {
    const id = `prefetch-silent-${index}`;
    const time = base + index * 100;
    return {
      id,
      sessionID,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: time, completed: time + 50 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [{
        id: `${id}:part`,
        kind: "tool",
        call: {
          tool: "read",
          callID: `${id}:read`,
          path: `fixture-${index}.txt`,
          status: "completed",
          loaded: [],
          time: { start: time, end: time + 25 },
        },
      }],
    };
  });
  const tail: Message[] = Array.from({ length: 36 }, (_, index) => ({
    id: `prefetch-tail-${index}`,
    sessionID,
    role: "user",
    time: { created: base + (silent.length + index) * 100 },
    parts: [{
      id: `prefetch-tail-${index}:text`,
      kind: "text",
      synthetic: false,
      blocks: [{
        b: "paragraph",
        inline: [{ i: "text", text: `Later prompt ${index}` }],
      }],
    }],
  }));
  return [...suppressed, ...silent, ...tail];
}

interface FoldSourceProbe {
  foldSourceRegions: WeakSet<Element>;
}

for (const fail of [false, true]) {
  test(`messages.turn-path-fold-auto-prefetch${fail ? "-retry" : ""}`, {
    tag: ["@messages"],
  }, async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Older history behind a silent fold",
      messages: Array.from({ length: 11 }, (_, index) => ({
        parts: index === 0
          ? [{ type: "text", text: "Native earlier prompt" }]
          : [],
      })),
    });
    const newest = foldedPagingMessages(session.id);
    await page.setViewportSize({ width: 1280, height: 1800 });
    await page.addInitScript(() => {
      const sourceRegions = new WeakSet<Element>();
      (globalThis as typeof globalThis & FoldSourceProbe).foldSourceRegions =
        sourceRegions;
      const observe = IntersectionObserver.prototype.observe;
      IntersectionObserver.prototype.observe = function (element) {
        if (
          this.root instanceof Element && this.root.matches(".otk-messages")
        ) {
          sourceRegions.add(element);
        }
        observe.call(this, element);
      };
    });
    const capture = await wire(page);
    const messageRead = (request?: Frame) =>
      request?.method === "session.messages" &&
      request.params?.sessionID === session.id;
    capture.hold((frame, request) =>
      messageRead(request) &&
      (frame.t === "load.chunk" || frame.t === "request.result")
    );
    const body = (frame: Frame) =>
      frame.t === "load.chunk"
        ? (frame.data as { page?: MessagePage }).page
        : undefined;
    await page.goto(`${state.url}/#/local/${session.id}`);
    await expect.poll(() =>
      capture.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    const initial = capture.held.map(({ frame }) => body(frame)).find((
      page,
    ): page is MessagePage => !!page)!;
    const { older } = initial;
    expect(older).not.toBeNull();
    const items = [...initial.items, ...newest].sort(
      (a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id),
    );
    // Preserve native identities and coverage. The newest native prompts have
    // no presentation in this fixture, so the first visible row is the fold.
    for (const { frame, deliver } of capture.held.splice(0)) {
      const page = body(frame);
      if (page) {
        capture.fault({
          ...frame,
          // The server's digests name only its own bodies.
          data: {
            ...(frame.data as object),
            page: { ...page, items, bodies: undefined },
          },
        });
      } else deliver();
    }
    const pane = page.getByRole("region", { name: "Transcript", exact: true });
    const source = pane.locator("[data-message-count]");
    const manual = pane.getByRole("button", {
      name: "Load older messages",
      exact: true,
    });
    const fold = pane.getByRole("button", {
      name: "15 silent turns",
      exact: true,
    });
    const earliest = pane.getByText("Native earlier prompt", { exact: true });
    const olderReads = () =>
      capture.sent.map(({ frame }) => frame).filter((frame) =>
        messageRead(frame) && !!frame.params?.before
      );
    await expect(source).toHaveAttribute(
      "data-message-count",
      `${items.length}`,
    );
    await expect(pane.getByText("Later prompt 35", { exact: true }))
      .toBeInViewport();
    await expect(earliest).toHaveCount(0);
    expect(olderReads()).toHaveLength(0);
    await expect.soft(manual).toHaveCount(0);

    await scrollTranscript(page, false);
    if (!await fold.count()) {
      await revealAcquired(page, ".otk-turn-path-fold-toggle");
    }
    await expect(fold).toBeInViewport();
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(pane.locator('[data-message^="prefetch-silent-"]'))
      .toHaveCount(0);
    await expect.soft.poll(() =>
      fold.evaluate((button) => {
        const { foldSourceRegions } = globalThis as
          & typeof globalThis
          & FoldSourceProbe;
        return [button.closest(".otk-turn-path-fold-frame")!, button].map(
          (element) => foldSourceRegions.has(element),
        );
      })
    ).toEqual([true, true]);
    await expect.poll(() => olderReads().map(({ params }) => params?.before))
      .toEqual([older]);
    await expect.poll(() =>
      capture.held.some(({ frame }) => frame.t === "request.result")
    ).toBe(true);
    await expect.soft(manual).toHaveCount(0);
    if (fail) {
      const result = capture.held.find(({ frame }) =>
        frame.t === "request.result"
      )!;
      capture.held.splice(0);
      capture.release();
      capture.fault({
        ...result.frame,
        outcome: {
          ok: false,
          error: {
            code: "transport.disconnected",
            retry: "new-intent",
            diagnosticID: "turn-path-older-retry",
          },
        },
      });
      await expect(manual).toBeVisible();
      expect(olderReads()).toHaveLength(1);
      await manual.click();
      await expect.poll(() => olderReads().map(({ params }) => params?.before))
        .toEqual([older, older]);
    } else {
      capture.release();
    }
    await expect(source).toHaveAttribute(
      "data-message-count",
      `${items.length + 1}`,
    );
    await scrollTranscript(page, false);
    await expect(earliest).toBeInViewport();
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(manual).toHaveCount(0);
    expect(olderReads()).toHaveLength(fail ? 2 : 1);
  });
}

type SpineAnchor = Awaited<ReturnType<typeof spineAnchor>>;

function spineAnchor(row: Locator, faceSelector: string, tailRail = false) {
  return row.evaluate((element, { faceSelector, tailRail }) => {
    const pins = element.querySelectorAll(".otk-turn-path-pin");
    const pin = tailRail ? pins[pins.length - 1] : pins[0];
    const mark = pins[0].querySelector(
      ".otk-turn-path-bead, .otk-turn-path-fold-sign",
    )!.getBoundingClientRect();
    const face = element.querySelector(faceSelector)!.getBoundingClientRect();
    const box = pin.getBoundingClientRect();
    function railWidth(pseudo: "::before" | "::after") {
      const style = getComputedStyle(pin, pseudo);
      return style.display === "none" ? "hidden" : style.borderLeftWidth;
    }
    return {
      faceTop: face.top,
      faceBottom: face.bottom,
      centerError: Math.abs(
        mark.top + mark.height / 2 - (face.top + face.height / 2),
      ),
      pinTop: box.top,
      pinBottom: box.bottom,
      railX: box.left + box.width / 2,
      railBefore: railWidth("::before"),
      railAfter: railWidth("::after"),
    };
  }, { faceSelector, tailRail });
}

function expectSpineJoin(
  name: string,
  upper: SpineAnchor,
  lower: SpineAnchor,
  minimumClearance: number,
) {
  const clearance = lower.faceTop - upper.faceBottom;
  const railGap = lower.pinTop - upper.pinBottom;
  console.log(
    `${name}: clearance=${clearance.toFixed(2)} px; rail gap=${
      railGap.toFixed(2)
    } px`,
  );
  expect.soft(clearance, `${name} clearance`).toBeGreaterThanOrEqual(
    minimumClearance,
  );
  expect.soft(railGap, `${name} rail gap`).toBe(0);
  expect.soft(lower.railX, `${name} rail centerline`).toBe(upper.railX);
  expect.soft([upper.railAfter, lower.railBefore], `${name} rail widths`)
    .toEqual(["1px", "1px"]);
}

function expectSpineCenter(name: string, anchor: SpineAnchor) {
  console.log(`${name}: center error=${anchor.centerError.toFixed(2)} px`);
  expect.soft(anchor.centerError, `${name} center error`).toBeLessThanOrEqual(
    0.5,
  );
}

interface ContextSpineFixture {
  kind: string;
  title: string;
  detail: string;
  tone?: Activity["tone"];
}

const systemUpdate = {
  kind: "system",
  title: "System",
  detail: "Restart finished\nThe full update stays inspectable.",
};
const helperFinished = {
  kind: "subagent",
  title: "Helper finished",
  detail: "Checked the transcript",
};
for (
  const scenario of [
    {
      name: "system-and-helper",
      records: [systemUpdate, helperFinished],
      stops: ["event", "finish"],
    },
    {
      name: "permission-helper-system",
      records: [
        { kind: "permission", title: "Permission once", detail: "Read file" },
        helperFinished,
        systemUpdate,
      ],
      stops: ["permission-allowed", "finish", "event"],
    },
    {
      name: "error-breakout",
      records: [systemUpdate, {
        kind: "subagent-failure",
        title: "Helper failed",
        detail: "No provider route",
        tone: "error",
      }],
      stops: ["event", "error"],
    },
    {
      name: "future-native-event",
      records: [{
        kind: "future-unknown-record",
        title: "Future native update",
        detail: "A new event arrived\nIts full body still appears.",
      }],
      stops: ["event"],
    },
  ] satisfies {
    name: string;
    records: ContextSpineFixture[];
    stops: string[];
  }[]
) {
  test(`messages.turn-path-context-${scenario.name}`, {
    tag: ["@messages"],
  }, async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: `Context spine: ${scenario.name}`,
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });
    const seed = "Reply directly above the context interval.";
    await state.queue([seed]);
    await prompt(page, "Start the context interval geometry proof.");
    const aboveID = await settledNativeReply(state, session.id, seed);
    const above = page.locator(`[data-message="${aboveID}"]`);
    await expect(above.getByText(seed)).toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);
    socket.hold((frame) =>
      frame.t === "content" && frame.sessionID === session.id
    );
    const clock = socket.received.slice().reverse().find((frame) =>
      frame.t === "content" && frame.sessionID === session.id && frame.clock
    )?.clock as ContentClock | undefined;
    if (!clock) throw new Error("Missing content clock for context interval");
    let seq = clock.seq;
    function upsert(message: Message) {
      socket.fault({
        t: "content",
        sessionID: session.id,
        clock: { ...clock, seq: ++seq },
        event: { op: "message.upsert", message },
      });
    }
    const start = Date.now() + 10_000;
    scenario.records.forEach((record: ContextSpineFixture, index) => {
      const id = `context-spine-${index}`;
      upsert({
        id,
        sessionID: session.id,
        role: "context",
        time: { created: start + index },
        parts: [{
          kind: "external",
          id: `${id}:record`,
          name: `fixture/${record.kind}`,
          activity: {
            kindLabel: record.title,
            summary: {
              kind: record.kind,
              noun: record.kind,
              plural: `${record.kind}s`,
            },
            title: record.title,
            detail: record.detail,
            layout: "row",
            category: "record",
            tone: record.tone ?? "normal",
          },
        }],
      });
    });
    const tail = "Reply directly below the context interval.";
    upsert({
      id: "context-spine-tail",
      sessionID: session.id,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: start + 100, completed: start + 200 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [{
        kind: "text",
        id: "context-spine-tail:text",
        synthetic: false,
        blocks: [{ b: "paragraph", inline: [{ i: "text", text: tail }] }],
      }],
    });
    const below = page.locator('[data-message="context-spine-tail"]');
    await expect(below.getByText(tail)).toBeVisible();
    const interval = page.locator(
      '[data-background-interval][data-record-members*="context-spine-0"]',
    );
    const fold = interval.getByRole("button", { name: /^\d+ steps$/ });
    const rows = interval.locator("[data-turn-path-kind]");
    const aboveEnd = above.locator('[data-turn-path-kind="end"]');
    await expect(aboveEnd.locator(".otk-turn-path-mark.is-end")).toBeVisible();
    await expect(aboveEnd.locator(".otk-turn-path-pin")).not.toHaveClass(
      /\bis-passthrough\b/,
    );
    const aboveAnchor = await spineAnchor(above, ".otk-reply-end", true);
    const belowAnchor = () =>
      spineAnchor(
        below.locator('[data-turn-path-kind="reply"]'),
        ".otk-message-content p",
      );
    if (scenario.stops.length > 1 && !scenario.stops.includes("error")) {
      await expect(fold).toHaveAttribute("aria-expanded", "false");
      const card = await spineAnchor(fold, ".otk-fold-card-surface");
      expectSpineJoin("reply -> closed interval fold", aboveAnchor, card, 0);
      expectSpineJoin(
        "closed interval fold -> reply",
        card,
        await belowAnchor(),
        0,
      );
      await fold.click();
    } else {
      await expect(fold).toHaveCount(0);
    }
    const fixtureRows = rows.and(
      page.locator('[data-turn-path-members*="context-spine-"]'),
    );
    await expect(fixtureRows).toHaveCount(scenario.stops.length);
    expect(
      await fixtureRows.evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-turn-path-kind"))
      ),
    ).toEqual(scenario.stops);
    let previous = await fold.count()
      ? await spineAnchor(fold, ".otk-fold-card-surface")
      : aboveAnchor;
    for (const [index, row] of (await rows.all()).entries()) {
      const anchor = await spineAnchor(row, ".otk-turn-path-chip");
      const label = `${scenario.name} stop ${index + 1}`;
      expectSpineCenter(label, anchor);
      expectSpineJoin(label, previous, anchor, 0);
      previous = anchor;
    }
    expectSpineJoin(
      `${scenario.name} -> reply`,
      previous,
      await belowAnchor(),
      0,
    );
    const firstEvent = fixtureRows.and(
      page.locator('[data-turn-path-kind="event"]'),
    )
      .first();
    await firstEvent.locator(".otk-turn-path-chip").click();
    await expect(firstEvent.locator(".otk-turn-path-note")).toContainText(
      scenario.name === "future-native-event"
        ? "Its full body still appears."
        : "The full update stays inspectable.",
    );
    socket.release();
  });
}

test("messages.turn-path-silent-fold-discloses-one-turn-at-a-time", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const socket = await wire(page);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Silent turn fold",
  });
  await openSession(state, page, session.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  const aboveText = "The visible reply above the silent turns.";
  await state.queue([aboveText]);
  await prompt(page, "Start the autonomous turns.");
  const aboveID = await settledNativeReply(state, session.id, aboveText);
  const above = page.locator(`[data-message="${aboveID}"]`);
  await expect(above.getByText(aboveText)).toBeVisible();
  await expect(page.locator(".otk-response-progress")).toHaveCount(0);

  const clock = socket.received.slice().reverse().find((frame) =>
    frame.t === "content" && frame.sessionID === session.id && frame.clock
  )?.clock as ContentClock | undefined;
  if (!clock) throw new Error("Missing content clock for the seed reply");
  let seq = clock.seq;
  function upsert(message: Message) {
    socket.fault({
      t: "content",
      sessionID: session.id,
      clock: { ...clock, seq: ++seq },
      event: { op: "message.upsert", message },
    });
  }

  const base = Date.now() + 10_000;
  const model = { provider: "fixture", model: "scripted" };
  function silent(id: string, at: number, calls: ToolCall[]): AssistantMessage {
    return {
      id,
      sessionID: session.id,
      role: "assistant",
      agent: "build",
      model,
      time: { created: at, completed: at + 800 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0.05,
      interrupted: false,
      parts: calls.map((call) => ({ kind: "tool", id: call.callID, call })),
    };
  }
  function read(
    n: number,
    at: number,
    status: "error" | "completed" = "completed",
  ): ToolCall {
    return {
      tool: "read",
      callID: `fold-read-${n}-${status}`,
      path: `${state.directory}/turn-${n}.txt`,
      loaded: [],
      time: { start: at, end: at + 150 },
      status,
      ...(status === "error" ? { error: "Read failed once" } : {}),
    };
  }
  function permission(n: number, time: number): Message {
    return {
      id: `fold-permission-${n}`,
      sessionID: session.id,
      role: "context",
      time: { created: time },
      parts: [{
        kind: "external",
        id: `fold-grant-${n}`,
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          detail: `Turn ${n} grant`,
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
        },
      }],
    };
  }
  for (let n = 1; n <= 4; n++) {
    const at = base + n * 1000;
    const calls = [read(n, at + 350)];
    if (n === 1) {
      calls.unshift({
        tool: "skill",
        callID: "fold-skill",
        name: "fixture-fold-skill",
        status: "completed",
        time: { start: at, end: at + 100 },
        output: "Skill used by Turn 1.",
      });
    }
    if (n === 2) calls.unshift(read(n, at, "error"));
    upsert(permission(n, at - 100));
    upsert(silent(`fold-turn-${n}`, at, calls));
  }
  const belowText = "The visible reply below the silent turns.";
  const belowMessage = silent("fold-below", base + 5000, []);
  belowMessage.parts.push({
    kind: "text",
    id: "fold-below-text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: belowText }] }],
  });
  upsert(belowMessage);
  const below = page.locator('[data-message="fold-below"]');
  await expect(below.getByText(belowText)).toBeVisible();

  const fold = page.locator(".otk-turn-path-fold");
  const outer = fold.getByRole("button", { name: /^4 silent turns/ });
  const turns = fold.getByRole("button", { name: /^Turn [1-4]$/ });
  const raw = page.locator('[data-message^="fold-turn-"]');
  await expect(outer).toBeVisible();
  await expect(outer).toHaveAttribute("aria-expanded", "false");
  await expect(outer.locator(".otk-turn-path-fold-layer")).toHaveCount(2);
  await expect(outer.locator(".otk-turn-path-fold-sign")).toHaveCSS(
    "width",
    "18px",
  );
  await expect(outer.locator(".otk-turn-path-fold-plus"))
    .not.toHaveCSS("display", "none");
  await expect(outer.locator(".otk-turn-path-fold-badge")).toHaveText([
    "x 1",
    "x 4",
    "x 4",
    "x 1",
  ]);
  await expect(outer.locator(".otk-turn-path-fold-icon")).toBeVisible();
  await expect(outer.locator(".otk-turn-path-fold-fact").first()).toHaveText(
    "4",
  );
  await expect(outer).not.toContainText("silent turn");
  await expect(outer).not.toContainText("action");
  await expect(outer).toContainText("1 error");
  await expect(turns).toHaveCount(0);
  await expect(raw).toHaveCount(0);
  await expect(page.locator('[data-turn-path-kind="permission-allowed"]'))
    .toHaveCount(0);

  const rail = await fold.evaluate((element, id) => {
    const above = document.querySelector(`[data-message="${id}"]`)!;
    const below = document.querySelector('[data-message="fold-below"]')!;
    const abovePins = above.querySelectorAll(".otk-turn-path-pin");
    const abovePin = abovePins[abovePins.length - 1]!;
    const foldPin = element.querySelector(".otk-turn-path-pin")!;
    const belowPin = below.querySelector(".otk-turn-path-pin")!;
    const before = (pin: Element) => getComputedStyle(pin, "::before");
    const after = (pin: Element) => getComputedStyle(pin, "::after");
    const a = abovePin.getBoundingClientRect();
    const f = foldPin.getBoundingClientRect();
    const b = belowPin.getBoundingClientRect();
    return {
      gaps: [f.top - a.bottom, b.top - f.bottom],
      centers: [a, f, b].map((rect) => rect.left + rect.width / 2),
      rails: [
        after(abovePin),
        before(foldPin),
        after(foldPin),
        before(belowPin),
      ].map((style) =>
        style.display === "none" ? "hidden" : style.borderLeftWidth
      ),
    };
  }, aboveID);
  expect(rail.gaps).toEqual([0, 0]);
  expect(rail.rails).toEqual(["1px", "1px", "1px", "1px"]);
  expect(rail.centers).toEqual(Array(3).fill(rail.centers[0]));

  const stack = await spineAnchor(outer, ".otk-fold-card-stack");
  const belowRow = below.locator('[data-turn-path-kind="reply"]');
  const belowProse = await spineAnchor(belowRow, ".otk-message-content p");
  expectSpineJoin("stacked fold -> prose reply", stack, belowProse, 8);
  expectSpineCenter("reply below stacked fold", belowProse);
  expectSpineCenter(
    "closed outer fold sign",
    await spineAnchor(outer, ".otk-fold-card-surface"),
  );

  await outer.locator(".otk-turn-path-fold-sign").click();
  await expect(outer).toHaveAttribute("aria-expanded", "true");
  await expect(outer.locator(".otk-turn-path-fold-plus"))
    .toHaveCSS("display", "none");
  await expect(turns).toHaveCount(4);
  await expect(raw).toHaveCount(0);
  await expect(turns.nth(1).locator(".otk-turn-path-fold-sign"))
    .toHaveCSS("width", "16px");
  await expect(turns.nth(1).locator(".otk-turn-path-fold-badge")).toHaveText([
    "x 1",
    "x 1",
    "x 1",
  ]);

  expectSpineCenter(
    "open outer fold sign",
    await spineAnchor(outer, ".otk-fold-card-surface"),
  );
  const innerCards = await Promise.all(
    (await turns.all()).map((turn) =>
      spineAnchor(turn, ".otk-fold-card-surface")
    ),
  );
  for (const [index, card] of innerCards.entries()) {
    expectSpineCenter(`Turn ${index + 1} fold sign`, card);
    if (index > 0) {
      expectSpineJoin(
        `Turn ${index} -> Turn ${index + 1} cards`,
        innerCards[index - 1]!,
        card,
        10,
      );
    }
  }

  const second = fold.getByRole("button", { name: "Turn 2", exact: true });
  await second.click();
  await expect(raw).toHaveCount(1);
  const reply = page.locator('[data-message="fold-turn-2"]');
  await expect(reply).toBeVisible();
  await expect(reply.locator('[data-turn-path-kind="error"]')).toBeVisible();
  await expect(fold.locator('[data-turn-path-kind="permission-allowed"]'))
    .toHaveCount(1);
  await expect.poll(() =>
    turns.evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-expanded"))
    )
  ).toEqual(["false", "true", "false", "false"]);
  await reply.locator(".otk-turn-path-chip").first().focus();
  await page.keyboard.press("Escape");
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute("aria-expanded", "false");
  await expect(raw).toHaveCount(0);
  await outer.locator(".otk-turn-path-fold-sign").click();
  await expect(outer).toHaveAttribute("aria-expanded", "false");
  await expect(turns).toHaveCount(0);

  upsert(permission(5, base + 4500));
  const permissionRow = page.locator(
    '[data-turn-path-kind="permission-allowed"]',
  );
  await expect(permissionRow.locator(".otk-turn-path-chip")).toBeVisible();
  const permissionPill = await spineAnchor(
    permissionRow,
    ".otk-turn-path-chip",
  );
  expectSpineJoin(
    "stacked fold -> permission pill",
    await spineAnchor(outer, ".otk-fold-card-stack"),
    permissionPill,
    8,
  );
  expectSpineCenter("permission pill", permissionPill);
  expect.soft(permissionPill.faceBottom - permissionPill.faceTop).toBe(28);

  const running = silent("unfolded-running", base + 7000, []);
  running.time = { created: base + 7000 };
  const failed = silent("unfolded-failed", base + 6000, [
    read(5, base + 6100, "error"),
  ]);
  failed.runStatus = {
    turnID: failed.id,
    state: "failed",
    cause: "No recovery",
    at: base + 6800,
  };
  // Upsert in temporal order, keeping the running tail genuinely active.
  upsert(failed);
  upsert(running);
  await expect(page.locator('[data-message="unfolded-failed"]')).toBeVisible();
  await expect(page.locator('[data-message="unfolded-running"]')).toBeVisible();
  await expect(fold).toHaveCount(1);
});

test("messages.turn-path-silent-fold-own-usage-and-bare-badges", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const socket = await wire(page);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Split silent reply usage",
  });
  await state.product("prefs.set", { key: "showCost", value: true });
  await openSession(state, page, session.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  const seed = "The visible start of the shared turn.";
  await state.queue([seed]);
  await prompt(page, "Start the shared turn.");
  await settledNativeReply(state, session.id, seed);
  await expect(page.getByText(seed, { exact: true })).toBeVisible();
  await expect(page.locator(".otk-response-progress")).toHaveCount(0);
  const replyTo = await page.locator('[data-role="user"]').last()
    .getAttribute("data-message");
  const clock = socket.received.slice().reverse().find((frame) =>
    frame.t === "content" && frame.sessionID === session.id && frame.clock
  )?.clock as ContentClock | undefined;
  if (!replyTo || !clock) throw new Error("Missing seed turn or content clock");
  let seq = clock.seq;
  function upsert(message: Message) {
    socket.fault({
      t: "content",
      sessionID: session.id,
      clock: { ...clock, seq: ++seq },
      event: { op: "message.upsert", message },
    });
  }
  const base = Date.now() + 10_000;
  const tokens = {
    input: 1,
    output: 1,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  for (let index = 1; index <= 5; index++) {
    const id = `split-fold-${index}`;
    const created = base + index * 1000;
    upsert({
      id: `${id}:permission`,
      sessionID: session.id,
      role: "context",
      time: { created: created - 100 },
      parts: [{
        kind: "external",
        id: `${id}:grant`,
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
        },
      }],
    });
    upsert({
      id,
      sessionID: session.id,
      role: "assistant",
      replyTo,
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created, completed: created + index * 200 },
      tokens,
      cost: index * 0.05,
      interrupted: false,
      parts: [{
        kind: "tool",
        id: `${id}:part`,
        call: {
          tool: "read",
          callID: `${id}:read`,
          status: "completed",
          path: `${state.directory}/${id}.txt`,
          loaded: [],
          time: { start: created, end: created + 100 },
        },
      }],
    });
  }
  upsert({
    id: "split-fold-tail",
    sessionID: session.id,
    role: "assistant",
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    time: { created: base + 8000, completed: base + 8100 },
    tokens,
    cost: 0,
    interrupted: false,
    parts: [{
      kind: "text",
      id: "split-fold-tail:text",
      synthetic: false,
      blocks: [{
        b: "paragraph",
        inline: [{ i: "text", text: "After the fold." }],
      }],
    }],
  });
  await expect(page.getByText("After the fold.", { exact: true }))
    .toBeVisible();
  const outer = page.locator(".otk-turn-path-fold").getByRole("button", {
    name: /^5 silent turns/,
  });
  await expect(outer).toBeVisible();

  // The six replies in this fixture share one cumulative digest. The five
  // rows in the fold have $0.75 / 3s of their own work altogether.
  socket.hold((frame) =>
    frame.t === "index.snapshot" || frame.t === "index.patch"
  );
  const indexFrames = socket.received.filter((frame) =>
    frame.t === "index.snapshot" || frame.t === "index.patch"
  );
  const lastIndex = indexFrames.at(-1);
  if (!lastIndex) throw new Error("Missing session index");
  const digestRevision = Math.max(
    0,
    ...indexFrames.flatMap((frame) =>
      frame.t === "index.snapshot"
        ? (frame.entries as IndexEntry[]).flatMap((entry) =>
          entry.id === session.id ? [entry.digest.revision] : []
        )
        : (frame.ops as IndexOp[]).flatMap((op) =>
          op.op === "digest" && op.id === session.id
            ? [op.revision]
            : op.op === "upsert" && op.entry.id === session.id
            ? [op.entry.digest.revision]
            : []
        )
    ),
  ) + 1;
  const total: UsageSummary = {
    calls: 6,
    cost: 1.25,
    tokens,
    timing: {
      state: "known",
      start: base,
      end: base + 7500,
      workingMs: 7500,
    },
    contextPeak: 1,
  };
  socket.fault({
    t: "index.patch",
    rev: Number(lastIndex.rev) + 1,
    ops: [{
      op: "digest",
      id: session.id,
      revision: digestRevision,
      summary: { state: "ready", revision: digestRevision },
      turns: {
        upsert: {
          [replyTo]: {
            state: "known",
            final: true,
            witness: { source: "fixture", revision: 1 },
            value: total,
          },
        },
        remove: [],
      },
      deleted: null,
    }] satisfies IndexOp[],
  });

  await expect.soft(outer).toContainText("$0.75");
  await expect.soft(outer.locator("time")).toHaveAttribute("datetime", "PT3S");
  const badge = outer.getByRole("img", { name: "5 tool stops" });
  await expect(badge).toHaveText("x 5");
  const badgePaint = await badge.evaluate((element) => {
    const style = getComputedStyle(element);
    return [
      style.backgroundColor,
      style.paddingInlineStart,
      style.borderRadius,
    ];
  });
  expect.soft(badgePaint).toEqual(["rgba(0, 0, 0, 0)", "0px", "0px"]);
  const corners = await outer.locator(".otk-fold-card-surface.is-stacked")
    .evaluate((element) => {
      const style = getComputedStyle(element);
      return [
        style.borderTopLeftRadius,
        style.borderTopRightRadius,
        style.borderBottomLeftRadius,
        style.borderBottomRightRadius,
      ];
    });
  expect(corners[1]).not.toBe("0px");
  expect.soft(corners).toEqual(Array(4).fill(corners[1]));
});

test("messages.turn-path-spine-geometry-and-interactions", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Variant C turn path spine",
  });
  await openSession(state, page, session.id);

  await state.controller.call("writeProjectFiles", {
    lease: state.lease.lease,
    files: {
      "spine-check.txt": [
        "spine result",
        "x".repeat(600),
        ...Array(32).fill("another line"),
      ]
        .join("\n"),
    },
  });
  await toolScript(state, "read", {
    filePath: `${state.directory}/spine-check.txt`,
  }, prose);
  await prompt(page, "Verify the Variant C turn path spine.");
  await settledNativeReply(state, session.id, prose);

  const reply = page.locator("[data-role=assistant]").last();
  await expect(reply.getByText(prose)).toBeVisible();

  const toolRow = reply.locator('[data-turn-path-kind="tool"]').first();
  const replyRow = reply.locator('[data-turn-path-kind="reply"]');
  const endRow = reply.locator('[data-turn-path-kind="end"]');
  await expect(toolRow).toBeVisible();
  await expect(replyRow).toBeVisible();
  await expect(endRow).toBeVisible();

  // Structural geometry probe: all spine beads share one vertical centerline,
  // and prose stays in one aligned right-hand column.
  const geometry = await reply.evaluate((article) => {
    const markCenterX = (kind: string) => {
      const box = article
        .querySelector(`[data-turn-path-kind="${kind}"] .otk-turn-path-mark`)!
        .getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const bodyLeft = (kind: string) =>
      article
        .querySelector(`[data-turn-path-kind="${kind}"] .otk-turn-path-body`)!
        .getBoundingClientRect().left;
    const replyMark = article
      .querySelector('[data-turn-path-kind="reply"] .otk-turn-path-mark')!
      .getBoundingClientRect();
    const firstParagraph = article
      .querySelector(".otk-message-content p")!
      .getBoundingClientRect();
    return {
      toolCenterX: markCenterX("tool"),
      replyCenterX: markCenterX("reply"),
      endCenterX: markCenterX("end"),
      toolBodyLeft: bodyLeft("tool"),
      replyBodyLeft: bodyLeft("reply"),
      endBodyLeft: bodyLeft("end"),
      replyMarkCenterY: replyMark.top + replyMark.height / 2,
      firstLineTop: firstParagraph.top,
      firstLineBottom: firstParagraph.bottom,
    };
  });
  expect(Math.abs(geometry.toolCenterX - geometry.replyCenterX))
    .toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.replyCenterX - geometry.endCenterX))
    .toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.toolBodyLeft - geometry.replyBodyLeft))
    .toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.replyBodyLeft - geometry.endBodyLeft))
    .toBeLessThanOrEqual(1);
  expect(geometry.replyMarkCenterY).toBeGreaterThanOrEqual(
    geometry.firstLineTop,
  );
  expect(geometry.replyMarkCenterY).toBeLessThanOrEqual(
    geometry.firstLineBottom,
  );

  // Hover preview via OTK's shared TooltipHost Popover.
  const toolBead = toolRow.locator(".otk-turn-path-bead");
  await expect(toolBead).toHaveAttribute("data-otk-tooltip", "action");
  await toolBead.hover();
  const tip = page.locator(".otk-popover-tooltip:popover-open");
  await expect(tip).toBeVisible();

  // Click the chip to unfold the tool's input and output without shifting prose;
  // press Escape to fold it away cleanly.
  const chip = toolRow.locator(".otk-turn-path-chip");
  const proseBefore = (await reply.locator(".otk-message-content")
    .boundingBox())!;
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  const details = toolRow.locator(".otk-turn-path-tool-details");
  await expect(details).toBeVisible();
  await expect(details).toContainText("spine-check.txt");
  await expect(details).toContainText("spine result");
  await expect(toolRow.locator(".otk-turn-path-note")).toHaveCount(0);
  const bounds = await details.evaluate((element) => ({
    scrollable: element.scrollHeight > element.clientHeight,
    overflow: element.closest(".otk-turn-path-body")!.scrollWidth -
      element.closest(".otk-turn-path-body")!.clientWidth,
  }));
  expect(bounds).toEqual({ scrollable: true, overflow: 0 });
  const proseExpanded = (await reply.locator(".otk-message-content")
    .boundingBox())!;
  expect(Math.abs(proseExpanded.x - proseBefore.x)).toBeLessThanOrEqual(1);

  await chip.focus();
  await page.keyboard.press("Escape");
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(details).toHaveCount(0);

  // Clicking the bead itself toggles the same inline detail.
  await toolBead.click();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(details).toBeVisible();
  await toolBead.click();
  await expect(chip).toHaveAttribute("aria-expanded", "false");

  // Clicking the Work log end bead opens the Work panel cleanly.
  await endRow.locator(".otk-turn-path-bead").click();
  await expect(workPanel(page)).toBeVisible();
});

test(
  "messages.turn-path-polish-rail-inline-worklog-hover-timing-error-and-empty-reply",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Turn path 2.326 polish",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: { "polish-check.txt": "ok" },
    });
    await toolScript(state, "read", {
      filePath: `${state.directory}/polish-check.txt`,
    }, prose);
    await prompt(
      page,
      "Verify 1px light-grey spine, inline Work log, and left hover timing.",
    );
    await settledNativeReply(state, session.id, prose);

    const reply = page.locator("[data-role=assistant]").last();
    const toolRow = reply.locator('[data-turn-path-kind="tool"]').first();
    const endRow = reply.locator('[data-turn-path-kind="end"]');
    await expect(toolRow).toBeVisible();
    await expect(endRow).toBeVisible();

    // 1px light-grey rail + gray hollow tool bead (not orange) + inline Work log inside footer.
    const styleFacts = await reply.evaluate((article) => {
      const toolPin = article.querySelector(
        '[data-turn-path-kind="tool"] .otk-turn-path-pin',
      )!;
      const afterStyle = getComputedStyle(toolPin, "::after");
      const toolMark = article.querySelector(
        '[data-turn-path-kind="tool"] .otk-turn-path-mark',
      )!;
      const markStyle = getComputedStyle(toolMark);
      const accent = getComputedStyle(document.documentElement)
        .getPropertyValue("--otk-accent-text").trim();
      const footer = article.querySelector(".otk-message-footer")!;
      const workStrip = footer.querySelector(".otk-work-strip");
      return {
        railWidth: afterStyle.borderLeftWidth,
        markBorderColor: markStyle.borderTopColor,
        accent,
        workStripInsideFooter: !!workStrip,
        totalWorkStrips: article.querySelectorAll(".otk-work-strip").length,
      };
    });
    expect(styleFacts.railWidth).toBe("1px");
    expect(styleFacts.workStripInsideFooter).toBe(true);
    expect(styleFacts.totalWorkStrips).toBe(1);
    // Tool bead border must not use orange accent (--otk-accent-text).
    const accentRgb = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.color = "var(--otk-accent-text)";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    expect(styleFacts.markBorderColor).not.toBe(accentRgb);

    // Left-of-dot plain quiet grey hover timing readout (no pill/card box, zero layout shift).
    const toolBead = toolRow.locator(".otk-turn-path-bead");
    const hoverTime = toolRow.locator(".otk-turn-path-hover-time");
    await expect(hoverTime).toHaveCount(1);
    const proseBefore = (await reply.locator(".otk-message-content")
      .boundingBox())!;
    await toolBead.hover();
    await expect.poll(async () =>
      await hoverTime.evaluate((el) => Number(getComputedStyle(el).opacity))
    ).toBe(1);
    const hoverFacts = await toolRow.evaluate((row) => {
      const time = row.querySelector(".otk-turn-path-hover-time")!;
      const mark = row.querySelector(".otk-turn-path-mark")!;
      const timeRect = time.getBoundingClientRect();
      const markRect = mark.getBoundingClientRect();
      const style = getComputedStyle(time);
      return {
        text: time.textContent?.trim() ?? "",
        leftOfDot: timeRect.right <= markRect.left + 1,
        background: style.backgroundColor,
        borderWidth: style.borderTopWidth,
      };
    });
    expect(hoverFacts.text).toMatch(/\d:\d{2}/);
    expect(hoverFacts.leftOfDot).toBe(true);
    expect(hoverFacts.background).toBe("rgba(0, 0, 0, 0)");
    expect(hoverFacts.borderWidth).toBe("0px");
    const proseAfter = (await reply.locator(".otk-message-content")
      .boundingBox())!;
    expect(Math.abs(proseAfter.x - proseBefore.x)).toBeLessThanOrEqual(1);

    // Failed tool renders red error bead on the spine with Show in Work log and no competing red left bar.
    await state.product("permission.auto", {
      sessionID: session.id,
      enabled: true,
    });
    const failAnswer = "The failing command finished.";
    await toolScript(state, "bash", {
      command: "exit 7",
      description: "Run failing check",
    }, failAnswer);
    await prompt(page, "Run a failing tool on the spine.");
    await settledNativeReply(state, session.id, failAnswer);

    const failedReply = page.locator("[data-role=assistant]").filter({
      has: page.locator('[data-turn-path-kind="error"]'),
    }).last();
    const errorRow = failedReply.locator('[data-turn-path-kind="error"]');
    await expect(errorRow).toHaveCount(1);
    await expect(errorRow.getByRole("button", { name: "Show in Work log" }))
      .toBeVisible();
    await expect(errorRow.locator(".otk-failure-signal")).toHaveCount(0);

    // Tool-only turn (empty prose) keeps white reply bead + quiet muted italic placeholder.
    await toolScript(state, "read", {
      filePath: `${state.directory}/polish-check.txt`,
    }, "");
    const beforeEmptyCount = await page.locator("[data-role=assistant]")
      .count();
    await prompt(page, "Run a tool with empty prose reply.");
    await expect.poll(async () =>
      await page.locator("[data-role=assistant]").count()
    ).toBeGreaterThan(beforeEmptyCount);
    const emptyReply = page.locator("[data-role=assistant]").last();
    await expect(emptyReply.locator('[data-turn-path-kind="reply"]'))
      .toBeVisible();
    await expect(emptyReply.locator(".otk-turn-path-empty")).toHaveText(
      "No text beyond tool calls.",
    );
    const emptyFontStyle = await emptyReply.locator(".otk-turn-path-empty")
      .evaluate((el) => getComputedStyle(el).fontStyle);
    expect(emptyFontStyle).toBe("italic");
  },
);

test(
  "messages.turn-path-interval-spine-continuity-and-dynamic-tail-append",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Interval spine continuity",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    const firstProse = "Turn above permission shield.";
    await state.queue([firstProse]);
    await prompt(page, "Start autonomous chain.");
    await settledNativeReply(state, session.id, firstProse);

    const turn1 = page.locator("[data-role=assistant]").last();
    await expect(turn1.getByText(firstProse)).toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);
    const turn1Id = (await turn1.getAttribute("data-message"))!;

    const latestClock = (): ContentClock => {
      let clock: ContentClock | undefined;
      for (const frame of socket.received) {
        if (
          frame.t === "content" && frame.sessionID === session.id &&
          frame.clock
        ) {
          const next = frame.clock as ContentClock;
          if (!clock || clock.epoch !== next.epoch || next.seq > clock.seq) {
            clock = { ...next };
          }
        } else if (frame.t === "load.chunk") {
          const data = frame.data as {
            kind?: string;
            page?: {
              sessionID?: string;
              clock?: ContentClock;
              catchup?: { clock: ContentClock }[];
            };
          } | undefined;
          if (
            data?.kind === "message-page" &&
            data.page?.sessionID === session.id
          ) {
            const clocks = [
              ...(data.page.clock ? [data.page.clock] : []),
              ...(data.page.catchup ?? []).map((item) => item.clock),
            ];
            for (const next of clocks) {
              if (
                !clock || clock.epoch !== next.epoch || next.seq > clock.seq
              ) {
                clock = { ...next };
              }
            }
          }
        }
      }
      if (!clock) throw new Error("Missing content clock for session");
      return clock;
    };

    // This portion supplies the transcript suffix; late native updates must not
    // claim the same sequence numbers as the test records.
    socket.hold((frame) =>
      frame.t === "content" && frame.sessionID === session.id
    );
    const clock = latestClock();
    const emitUpsert = (message: Message) => {
      clock.seq += 1;
      socket.fault({
        t: "content",
        sessionID: session.id,
        clock: { ...clock },
        event: { op: "message.upsert", message },
      });
    };

    const makePermission = (
      sessionID: string,
      id: string,
      created: number,
    ): Message => ({
      id,
      sessionID,
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:record`,
        name: "fixture/permission",
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          detail: "Write spine-proof.md",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
        },
      }],
    });

    const makeMilestone = (
      sessionID: string,
      id: string,
      created: number,
    ): Message => ({
      id,
      sessionID,
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:record`,
        name: "fixture/subagent",
        activity: {
          kindLabel: "Subagent result",
          summary: {
            kind: "subagent",
            noun: "helper finished",
            plural: "helpers finished",
          },
          entity: { label: "Junior", sessionID },
          title: "finished",
          detail: "Verify milestone rail",
          layout: "row",
          category: "delegation",
          tone: "normal",
        },
      }],
    });

    const makeAssistant = (
      sessionID: string,
      id: string,
      created: number,
      text: string,
    ): Message => ({
      id,
      sessionID,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created, completed: created + 100 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [{
        kind: "text",
        id: `${id}:text`,
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text }],
        }],
      }],
    });

    const measureChainGap = async (
      aboveSelector: string,
      middleSelector: string,
      belowSelector: string,
    ) => {
      return await page.evaluate(({ aboveSel, middleSel, belowSel }) => {
        const above = document.querySelector(aboveSel);
        const middle = document.querySelector(middleSel);
        const below = document.querySelector(belowSel);
        if (!above || !middle || !below) {
          throw new Error("Missing chain elements for geometry probe");
        }
        const abovePins = above.querySelectorAll(".otk-turn-path-pin");
        const abovePin = abovePins[abovePins.length - 1]!;
        const intervalRows = Array.from(
          middle.closest(".otk-turn-path")!.children,
        );
        const interveningPins = intervalRows.slice(
          0,
          intervalRows.indexOf(middle),
        )
          .flatMap((row) =>
            Array.from(row.querySelectorAll(".otk-turn-path-pin"))
          );
        const middlePin = middle.querySelector(".otk-turn-path-pin")!;
        const belowPin = below.querySelector(".otk-turn-path-pin")!;
        const aboveMark = above.querySelector(".otk-turn-path-mark")!
          .getBoundingClientRect();
        const middleMark = middle.querySelector(".otk-turn-path-mark")!
          .getBoundingClientRect();
        const belowMark = below.querySelector(".otk-turn-path-mark")!
          .getBoundingClientRect();
        const aboveRect = abovePin.getBoundingClientRect();
        const middleRect = middlePin.getBoundingClientRect();
        const belowRect = belowPin.getBoundingClientRect();
        const incoming = [
          aboveRect,
          ...interveningPins.map((pin) => pin.getBoundingClientRect()),
          middleRect,
        ];
        const milestone = middle.closest(".otk-turn-path-milestone")!;
        const belowRow = below.querySelector(".otk-turn-path-row")!;
        return {
          middleHasFirst: middle.classList.contains("is-first"),
          middleHasLast: middle.classList.contains("is-last"),
          middleHasTailMilestone: middle.classList.contains(
            "is-tail-milestone",
          ),
          milestoneHasBelow: milestone.classList.contains(
            "has-turn-path-below",
          ),
          milestoneMarginBottom: getComputedStyle(milestone).marginBottom,
          aboveMarginBottom: getComputedStyle(above).marginBottom,
          belowFirstRowHasFirst: belowRow.classList.contains("is-first"),
          aboveAfterDisplay: getComputedStyle(abovePin, "::after").display,
          middleBeforeDisplay: getComputedStyle(middlePin, "::before").display,
          middleAfterDisplay: getComputedStyle(middlePin, "::after").display,
          belowBeforeDisplay: getComputedStyle(belowPin, "::before").display,
          gapAbove: Math.max(
            ...incoming.slice(1).map((rect, i) =>
              Math.abs(rect.top - incoming[i].bottom)
            ),
          ),
          gapBelow: belowRect.top - middleRect.bottom,
          aboveCenterX: aboveMark.left + aboveMark.width / 2,
          middleCenterX: middleMark.left + middleMark.width / 2,
          belowCenterX: belowMark.left + belowMark.width / 2,
        };
      }, {
        aboveSel: aboveSelector,
        middleSel: middleSelector,
        belowSel: belowSelector,
      });
    };

    const baseTime = Date.now() + 10_000;

    // 1. Mount permission shield at the tail (no reply below yet).
    emitUpsert(makePermission(session.id, "perm-spine-1", baseTime));
    const permRow = page.locator('[data-turn-path-kind="permission-allowed"]');
    await expect(permRow).toBeVisible();
    await expect(permRow).toHaveClass(/\bis-last\b/);
    await expect(permRow).not.toHaveClass(/\bis-first\b/);

    // Open its inline disclosure before the next turn arrives to prove no remount.
    const permChip = permRow.locator(".otk-turn-path-chip");
    await permChip.click();
    await expect(permChip).toHaveAttribute("aria-expanded", "true");
    await expect(permRow.locator(".otk-turn-path-note")).toBeVisible();

    // 2. Dynamically stream Turn 2 in below the already-mounted permission shield.
    const secondProse = "Autonomous continuation below permission shield.";
    emitUpsert(
      makeAssistant(session.id, "turn-below-1", baseTime + 1000, secondProse),
    );
    const turn2 = page.locator('[data-message="turn-below-1"]');
    await expect(turn2.getByText(secondProse)).toBeVisible();

    // Permission shield must reactively connect below without dropping open disclosure.
    await expect(permRow).not.toHaveClass(/\bis-last\b/);
    await expect(permRow).not.toHaveClass(/\bis-first\b/);
    await expect(permRow).toHaveClass(/\bis-tail-milestone\b/);
    await expect(permChip).toHaveAttribute("aria-expanded", "true");
    await expect(permRow.locator(".otk-turn-path-note")).toBeVisible();

    // Close disclosure and verify 0px vertical gap above and below.
    await permChip.click();
    await expect(permChip).toHaveAttribute("aria-expanded", "false");
    const permGap = await measureChainGap(
      `[data-message="${turn1Id}"]`,
      '[data-turn-path-kind="permission-allowed"]',
      '[data-message="turn-below-1"]',
    );
    expect(permGap.middleHasFirst).toBe(false);
    expect(permGap.middleHasLast).toBe(false);
    expect(permGap.middleHasTailMilestone).toBe(true);
    expect(permGap.milestoneHasBelow).toBe(true);
    expect(permGap.milestoneMarginBottom).toBe("0px");
    expect(permGap.aboveMarginBottom).toBe("0px");
    expect(permGap.belowFirstRowHasFirst).toBe(false);
    expect(permGap.aboveAfterDisplay).not.toBe("none");
    expect(permGap.middleBeforeDisplay).not.toBe("none");
    expect(permGap.middleAfterDisplay).not.toBe("none");
    expect(permGap.belowBeforeDisplay).not.toBe("none");
    expect(Math.abs(permGap.gapAbove)).toBeLessThanOrEqual(1);
    expect(Math.abs(permGap.gapBelow)).toBeLessThanOrEqual(1);
    expect(Math.abs(permGap.aboveCenterX - permGap.middleCenterX))
      .toBeLessThanOrEqual(1);
    expect(Math.abs(permGap.middleCenterX - permGap.belowCenterX))
      .toBeLessThanOrEqual(1);

    // 3. Dynamically mount Junior finished milestone at tail, then stream Turn 3 below it.
    emitUpsert(makeMilestone(session.id, "milestone-spine-1", baseTime + 2000));
    const finishRow = page.locator('[data-turn-path-kind="finish"]');
    await expect(finishRow).toBeVisible();
    await expect(finishRow).toHaveClass(/\bis-last\b/);
    await expect(finishRow).not.toHaveClass(/\bis-first\b/);

    const thirdProse = "Turn after Junior finished.";
    emitUpsert(
      makeAssistant(session.id, "turn-below-2", baseTime + 3000, thirdProse),
    );
    await expect(
      page.locator('[data-message="turn-below-2"]').getByText(thirdProse),
    ).toBeVisible();

    const finishGap = await measureChainGap(
      '[data-message="turn-below-1"]',
      '[data-turn-path-kind="finish"]',
      '[data-message="turn-below-2"]',
    );
    expect(finishGap.middleHasFirst).toBe(false);
    expect(finishGap.middleHasLast).toBe(false);
    expect(finishGap.middleHasTailMilestone).toBe(true);
    expect(finishGap.milestoneHasBelow).toBe(true);
    expect(finishGap.milestoneMarginBottom).toBe("0px");
    expect(finishGap.aboveAfterDisplay).not.toBe("none");
    expect(finishGap.middleBeforeDisplay).not.toBe("none");
    expect(finishGap.middleAfterDisplay).not.toBe("none");
    expect(finishGap.belowBeforeDisplay).not.toBe("none");
    expect(Math.abs(finishGap.gapAbove)).toBeLessThanOrEqual(1);
    expect(Math.abs(finishGap.gapBelow)).toBeLessThanOrEqual(1);

    socket.release();
    // 4. Initial mount proof: Turn 1 -> permission shield -> Turn 2 already present on first paint.
    const session2 = await state.native<{ id: string }>("/session", "POST", {
      title: "Initial mount interval spine",
    });
    const isSession2PageChunk = (frame: {
      t: string;
      data?: unknown;
    }): boolean => {
      if (frame.t !== "load.chunk") return false;
      const data = frame.data as {
        kind?: string;
        page?: { sessionID?: string };
      } | undefined;
      return data?.kind === "message-page" &&
        data.page?.sessionID === session2.id;
    };
    socket.hold((frame, request) =>
      isSession2PageChunk(frame) ||
      (frame.t === "request.result" &&
        request?.method === "session.messages" &&
        request.params?.sessionID === session2.id)
    );
    await page.goto(`${state.url}/#/local/${session2.id}`);
    await expect.poll(() =>
      socket.held.some(({ frame }) => isSession2PageChunk(frame))
    ).toBe(true);
    const heldIndex = socket.held.findIndex(({ frame }) =>
      isSession2PageChunk(frame)
    );
    const held = socket.held.splice(heldIndex, 1)[0]!;
    const initChunk = held.frame as {
      t: "load.chunk";
      data: {
        kind: "message-page";
        page: {
          sessionID: string;
          items: Message[];
          [key: string]: unknown;
        };
      };
      [key: string]: unknown;
    };
    const t0 = Date.now() - 5000;
    const uInit: Message = {
      id: "u-init-1",
      sessionID: session2.id,
      role: "user",
      time: { created: t0 },
      parts: [{
        kind: "text",
        id: "u-init-1:text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Initial mount prompt" }],
        }],
      }],
    };
    const initItems: Message[] = [
      uInit,
      makeAssistant(session2.id, "a-init-1", t0 + 1000, "Initial turn 1"),
      makePermission(session2.id, "perm-init-1", t0 + 2000),
      makeAssistant(session2.id, "a-init-2", t0 + 3000, "Initial turn 2"),
    ];
    socket.fault({
      ...initChunk,
      data: {
        ...initChunk.data,
        page: {
          ...initChunk.data.page,
          items: initItems,
          bodies: undefined,
        },
      },
    });
    // Also patch any held request.result for session2's session.messages so it
    // never overwrites the seeded initial page.
    for (const item of socket.held.splice(0)) {
      if (
        item.frame.t === "request.result" &&
        item.request?.method === "session.messages" &&
        item.request.params?.sessionID === session2.id
      ) {
        const result = item.frame.result as {
          items?: Message[];
          [key: string]: unknown;
        } | undefined;
        if (result && Array.isArray(result.items)) {
          socket.fault({
            ...item.frame,
            result: { ...result, items: initItems, bodies: undefined },
          });
          continue;
        }
      }
      item.deliver();
    }
    socket.release();

    await expect(
      page.locator('[data-message="a-init-2"]').getByText("Initial turn 2"),
    ).toBeVisible();
    const initGap = await measureChainGap(
      '[data-message="a-init-1"]',
      '[data-turn-path-kind="permission-allowed"]',
      '[data-message="a-init-2"]',
    );
    expect(initGap.middleHasFirst).toBe(false);
    expect(initGap.middleHasLast).toBe(false);
    expect(initGap.middleHasTailMilestone).toBe(true);
    expect(initGap.milestoneHasBelow).toBe(true);
    expect(initGap.milestoneMarginBottom).toBe("0px");
    expect(initGap.aboveMarginBottom).toBe("0px");
    expect(initGap.belowFirstRowHasFirst).toBe(false);
    expect(initGap.middleAfterDisplay).not.toBe("none");
    expect(Math.abs(initGap.gapAbove)).toBeLessThanOrEqual(1);
    expect(Math.abs(initGap.gapBelow)).toBeLessThanOrEqual(1);
  },
);

test(
  "messages.turn-path-permission-dedup-and-detail-disclosure",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Permission spine dedup and details",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    const firstProse = "Turn before repeated external_directory grants.";
    await state.queue([firstProse]);
    await prompt(page, "Start permission dedup proof.");
    await settledNativeReply(state, session.id, firstProse);
    await expect(
      page.locator("[data-role=assistant]").last().getByText(
        firstProse,
      ),
    ).toBeVisible();
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);

    const latestClock = (): ContentClock => {
      let clock: ContentClock | undefined;
      for (const frame of socket.received) {
        if (
          frame.t === "content" && frame.sessionID === session.id &&
          frame.clock
        ) {
          const next = frame.clock as ContentClock;
          if (!clock || clock.epoch !== next.epoch || next.seq > clock.seq) {
            clock = { ...next };
          }
        } else if (frame.t === "load.chunk") {
          const data = frame.data as {
            kind?: string;
            page?: {
              sessionID?: string;
              clock?: ContentClock;
              catchup?: { clock: ContentClock }[];
            };
          } | undefined;
          if (
            data?.kind === "message-page" &&
            data.page?.sessionID === session.id
          ) {
            const clocks = [
              ...(data.page.clock ? [data.page.clock] : []),
              ...(data.page.catchup ?? []).map((item) => item.clock),
            ];
            for (const next of clocks) {
              if (
                !clock || clock.epoch !== next.epoch || next.seq > clock.seq
              ) {
                clock = { ...next };
              }
            }
          }
        }
      }
      if (!clock) throw new Error("Missing content clock for session");
      return clock;
    };

    let sentSeq = 0;
    const emitUpsert = (message: Message) => {
      const latest = latestClock();
      const seq = Math.max(latest.seq, sentSeq) + 1;
      sentSeq = seq;
      socket.fault({
        t: "content",
        sessionID: session.id,
        clock: { ...latest, seq },
        event: { op: "message.upsert", message },
      });
    };

    const makePermission = (
      id: string,
      created: number,
      options: {
        parameters?: { key: string; label: string; value: string }[];
        source?: { kind: string; preview?: string; payload?: string };
      },
    ): Message => ({
      id,
      sessionID: session.id,
      role: "context",
      time: { created },
      parts: [{
        kind: "external",
        id: `${id}:outcome`,
        name: "fixture/request-outcome",
        ...(options.source ? { source: options.source } : {}),
        activity: {
          kindLabel: "Permission",
          summary: {
            kind: "permission",
            noun: "permission",
            plural: "permissions",
          },
          title: "Permission once",
          detail: "external_directory",
          layout: "row",
          category: "record",
          tone: "normal",
          state: {
            key: "once",
            label: "once",
            facts: { active: false, terminal: true },
          },
          ...(options.parameters ? { parameters: options.parameters } : {}),
        },
      }],
    });

    const makeAssistant = (
      id: string,
      created: number,
      text: string,
    ): Message => ({
      id,
      sessionID: session.id,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created, completed: created + 100 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [{
        kind: "text",
        id: `${id}:text`,
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text }],
        }],
      }],
    });

    const baseTime = Date.now() + 10_000;

    // 1. Three consecutive identical permission records with patterns in parameters.
    emitUpsert(
      makePermission("perm-param-1", baseTime, {
        parameters: [
          { key: "actor", label: "actor", value: "auto" },
          { key: "outcome", label: "outcome", value: "once" },
          {
            key: "patterns",
            label: "patterns",
            value: "/home/user/Documents/otk/*",
          },
          { key: "requestID", label: "requestID", value: "per_1" },
        ],
      }),
    );
    emitUpsert(
      makePermission("perm-param-2", baseTime + 500, {
        parameters: [
          { key: "actor", label: "actor", value: "auto" },
          { key: "outcome", label: "outcome", value: "once" },
          {
            key: "patterns",
            label: "patterns",
            value: "/home/user/TemporaryFiles/otk/*",
          },
          { key: "requestID", label: "requestID", value: "per_2" },
        ],
      }),
    );
    emitUpsert(
      makePermission("perm-param-3", baseTime + 2000, {
        parameters: [
          { key: "actor", label: "actor", value: "auto" },
          { key: "outcome", label: "outcome", value: "once" },
          {
            key: "patterns",
            label: "patterns",
            value: "/home/user/Documents/otk/*",
          },
          { key: "requestID", label: "requestID", value: "per_3" },
        ],
      }),
    );

    const paramRows = page.locator(
      '[data-turn-path-kind="permission-allowed"]',
    );
    await expect(paramRows).toHaveCount(1);
    const paramRow = paramRows.first();
    const paramChip = paramRow.locator(".otk-turn-path-chip");
    const paramBead = paramRow.locator(".otk-turn-path-bead");
    await expect(paramRow.locator(".otk-turn-path-chip-text")).toHaveText(
      "Permission once · external_directory (3)",
    );

    // Clicking the pill unfolds real granted targets, then Escape closes cleanly.
    await expect(paramChip).toHaveAttribute("aria-expanded", "false");
    await paramChip.click();
    await expect(paramChip).toHaveAttribute("aria-expanded", "true");
    const paramNote = paramRow.locator(".otk-turn-path-note");
    await expect(paramNote).toBeVisible();
    await expect(paramNote).toContainText("3 grants");
    await expect(paramNote).toContainText("/home/user/Documents/otk/*");
    await expect(paramNote).toContainText("/home/user/TemporaryFiles/otk/*");
    await expect(paramNote).toContainText("actor: auto");

    await paramChip.focus();
    await page.keyboard.press("Escape");
    await expect(paramChip).toHaveAttribute("aria-expanded", "false");
    await expect(paramNote).toHaveCount(0);

    // Clicking the green shield bead unfolds and closes the same detail note.
    await paramBead.click();
    await expect(paramChip).toHaveAttribute("aria-expanded", "true");
    await expect(paramNote).toBeVisible();
    await expect(paramNote).toContainText("/home/user/Documents/otk/*");
    await paramBead.click();
    await expect(paramChip).toHaveAttribute("aria-expanded", "false");
    await expect(paramNote).toHaveCount(0);

    // 2. Historical already-persisted records (targets only in part.source).
    emitUpsert(
      makeAssistant(
        "turn-mid-dedup",
        baseTime + 3000,
        "Turn between parameter and historical permission intervals.",
      ),
    );
    await expect(
      page.locator('[data-message="turn-mid-dedup"]').getByText(
        "Turn between parameter and historical permission intervals.",
      ),
    ).toBeVisible();

    emitUpsert(
      makePermission("perm-hist-1", baseTime + 4000, {
        parameters: [
          { key: "outcome", label: "outcome", value: "once" },
          { key: "requestID", label: "requestID", value: "hist_1" },
        ],
        source: {
          kind: "fixture/request-outcome",
          preview: JSON.stringify({
            event: { type: "permission.replied", data: { reply: "once" } },
            request: {
              action: "external_directory",
              resources: ["/home/user/Documents/otk/plans/*"],
            },
          }),
        },
      }),
    );
    emitUpsert(
      makePermission("perm-hist-2", baseTime + 4500, {
        parameters: [
          { key: "outcome", label: "outcome", value: "once" },
          { key: "requestID", label: "requestID", value: "hist_2" },
        ],
        source: {
          kind: "fixture/request-outcome",
          payload: JSON.stringify({
            event: { type: "permission.replied", data: { reply: "once" } },
            request: {
              action: "external_directory",
              patterns: ["/home/user/Documents/otk/notes/*"],
            },
          }),
        },
      }),
    );
    emitUpsert(
      makePermission("perm-hist-3", baseTime + 5000, {
        parameters: [
          { key: "outcome", label: "outcome", value: "once" },
          { key: "requestID", label: "requestID", value: "hist_3" },
        ],
        source: {
          kind: "fixture/request-outcome",
          preview: JSON.stringify({
            event: { type: "permission.replied", data: { reply: "once" } },
            request: {
              action: "external_directory",
              resources: ["/home/user/Documents/otk/plans/*"],
            },
          }),
        },
      }),
    );

    // Total 2 collapsed permission rows across the 2 intervals (never 6).
    await expect(paramRows).toHaveCount(2);
    const histRow = paramRows.nth(1);
    const histChip = histRow.locator(".otk-turn-path-chip");
    const histBead = histRow.locator(".otk-turn-path-bead");
    await expect(histRow.locator(".otk-turn-path-chip-text")).toHaveText(
      "Permission once · external_directory (3)",
    );

    await histChip.click();
    await expect(histChip).toHaveAttribute("aria-expanded", "true");
    const histNote = histRow.locator(".otk-turn-path-note");
    await expect(histNote).toBeVisible();
    await expect(histNote).toContainText("3 grants");
    await expect(histNote).toContainText("/home/user/Documents/otk/plans/*");
    await expect(histNote).toContainText("/home/user/Documents/otk/notes/*");
    await histChip.click();
    await expect(histChip).toHaveAttribute("aria-expanded", "false");
    await expect(histNote).toHaveCount(0);

    await histBead.click();
    await expect(histChip).toHaveAttribute("aria-expanded", "true");
    await expect(histNote).toContainText("/home/user/Documents/otk/plans/*");
    await histBead.focus();
    await page.keyboard.press("Escape");
    await expect(histChip).toHaveAttribute("aria-expanded", "false");
    await expect(histNote).toHaveCount(0);
  },
);

test(
  "messages.turn-path-skill-stop-yellow-icon-link-preview-and-failed-error",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Skill spine stop",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    const seedProse = "Seed turn for skill spine proof.";
    await state.queue([seedProse]);
    await prompt(page, "Seed session clock.");
    await settledNativeReply(state, session.id, seedProse);
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);

    const latestClock = (): ContentClock => {
      let clock: ContentClock | undefined;
      for (const frame of socket.received) {
        if (
          frame.t === "content" && frame.sessionID === session.id &&
          frame.clock
        ) {
          const next = frame.clock as ContentClock;
          if (!clock || clock.epoch !== next.epoch || next.seq > clock.seq) {
            clock = { ...next };
          }
        } else if (frame.t === "load.chunk") {
          const data = frame.data as {
            kind?: string;
            page?: {
              sessionID?: string;
              clock?: ContentClock;
              catchup?: { clock: ContentClock }[];
            };
          } | undefined;
          if (
            data?.kind === "message-page" &&
            data.page?.sessionID === session.id
          ) {
            const clocks = [
              ...(data.page.clock ? [data.page.clock] : []),
              ...(data.page.catchup ?? []).map((item) => item.clock),
            ];
            for (const next of clocks) {
              if (
                !clock || clock.epoch !== next.epoch || next.seq > clock.seq
              ) {
                clock = { ...next };
              }
            }
          }
        }
      }
      if (!clock) throw new Error("Missing content clock for session");
      return clock;
    };

    let emittedSeq = 0;
    const emitUpsert = (message: Message) => {
      const latest = latestClock();
      emittedSeq = Math.max(latest.seq, emittedSeq) + 1;
      socket.fault({
        t: "content",
        sessionID: session.id,
        clock: { ...latest, seq: emittedSeq },
        event: { op: "message.upsert", message },
      });
    };

    const baseTime = Date.now() + 10_000;
    const skillName = "git-commit-hygiene";
    const skillText =
      "# Git Commit Hygiene\n\nKeep commit messages terse and self-contained.";
    const skillDir = `${state.directory}/skills/${skillName}`;
    const skillFile = `${skillDir}/SKILL.md`;
    const skillReplyProse = "Skill loaded and ready to apply.";

    emitUpsert({
      id: "assistant-skill-ok",
      sessionID: session.id,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: baseTime, completed: baseTime + 400 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [
        {
          kind: "tool",
          id: "part-skill-ok",
          call: {
            tool: "skill",
            callID: "call-skill-ok",
            name: skillName,
            status: "completed",
            time: { start: baseTime, end: baseTime + 150 },
            outputContent: {
              kind: "skill",
              text: skillText,
              directory: skillDir,
              paths: [skillFile],
            },
          },
        },
        {
          kind: "text",
          id: "part-skill-prose",
          synthetic: false,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: skillReplyProse }],
          }],
        },
      ],
    });

    const skillReply = page.locator('[data-message="assistant-skill-ok"]');
    await expect(skillReply.getByText(skillReplyProse)).toBeVisible();

    const skillRow = skillReply.locator('[data-turn-path-kind="skill"]');
    await expect(skillRow).toHaveCount(1);
    await expect(skillRow).toBeVisible();

    // No pill box, no disclosure chevron, no inline detail note.
    await expect(skillRow.locator(".otk-turn-path-chip")).toHaveCount(0);
    await expect(skillRow.locator(".otk-disclosure-chevron")).toHaveCount(0);
    await expect(skillRow.locator(".otk-turn-path-note")).toHaveCount(0);

    // Quiet "Load skill" prefix + direct link button for the skill name.
    await expect(skillRow.locator(".otk-turn-path-skill-prefix")).toHaveText(
      "Load skill",
    );
    const skillLink = skillRow.locator(".otk-turn-path-skill-link");
    await expect(skillLink).toHaveText(skillName);

    // Yellow hammer+wrench icon mark in --otk-lamp-finished at shield scale,
    // structurally centered with the link, and 0px vertical rail gap to the reply row.
    const facts = await skillReply.evaluate((article) => {
      const skill = article.querySelector('[data-turn-path-kind="skill"]')!;
      const reply = article.querySelector('[data-turn-path-kind="reply"]')!;
      const skillMark = skill.querySelector(".otk-turn-path-mark")!;
      const replyMark = reply.querySelector(".otk-turn-path-mark")!;
      const skillSvg = skillMark.querySelector("svg")!;
      const skillLinkEl = skill.querySelector(".otk-turn-path-skill-link")!;
      const skillPin = skill.querySelector(".otk-turn-path-pin")!;
      const replyPin = reply.querySelector(".otk-turn-path-pin")!;
      const probe = document.createElement("span");
      probe.style.color = "var(--otk-lamp-finished)";
      document.body.append(probe);
      const expectedYellow = getComputedStyle(probe).color;
      probe.remove();

      const skillMarkRect = skillMark.getBoundingClientRect();
      const replyMarkRect = replyMark.getBoundingClientRect();
      const skillLinkRect = skillLinkEl.getBoundingClientRect();
      const skillPinRect = skillPin.getBoundingClientRect();
      const replyPinRect = replyPin.getBoundingClientRect();
      return {
        isSkillMark: skillMark.classList.contains("is-skill"),
        markColor: getComputedStyle(skillMark).color,
        expectedYellow,
        svgPaths: skillSvg.querySelectorAll("path").length,
        markWidth: Math.round(skillMarkRect.width),
        markHeight: Math.round(skillMarkRect.height),
        skillMarkCenterX: skillMarkRect.left + skillMarkRect.width / 2,
        replyMarkCenterX: replyMarkRect.left + replyMarkRect.width / 2,
        skillMarkCenterY: skillMarkRect.top + skillMarkRect.height / 2,
        skillLinkCenterY: skillLinkRect.top + skillLinkRect.height / 2,
        railGap: replyPinRect.top - skillPinRect.bottom,
        skillAfterDisplay: getComputedStyle(skillPin, "::after").display,
        replyBeforeDisplay: getComputedStyle(replyPin, "::before").display,
      };
    });
    expect(facts.isSkillMark).toBe(true);
    expect(facts.markColor).toBe(facts.expectedYellow);
    expect(facts.svgPaths).toBeGreaterThanOrEqual(2);
    expect(facts.markWidth).toBe(16);
    expect(facts.markHeight).toBe(16);
    expect(Math.abs(facts.skillMarkCenterX - facts.replyMarkCenterX))
      .toBeLessThanOrEqual(1);
    expect(Math.abs(facts.skillMarkCenterY - facts.skillLinkCenterY))
      .toBeLessThanOrEqual(1);
    expect(Math.abs(facts.railGap)).toBeLessThanOrEqual(1);
    expect(facts.skillAfterDisplay).not.toBe("none");
    expect(facts.replyBeforeDisplay).not.toBe("none");

    // Clicking the skill link opens the skill-preview dialog with skill text + ToolPath facts,
    // and pressing Escape closes it and restores focus to the link.
    await skillLink.click();
    const dialog = page.locator('dialog[open][data-dialog="skill-preview"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h2")).toHaveText(`Skill: ${skillName}`);
    await expect(
      dialog.getByText(`skills/${skillName}`, { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText(`skills/${skillName}/SKILL.md`, { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("Keep commit messages terse and self-contained."),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(skillLink).toBeFocused();

    // Clicking the yellow icon bead also opens the skill-preview dialog,
    // and clicking the dialog close button restores focus to the bead.
    const skillBead = skillRow.locator(".otk-turn-path-bead");
    await skillBead.click();
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("Keep commit messages terse and self-contained."),
    ).toBeVisible();
    await dialog.getByRole("button", { name: `Close Skill: ${skillName}` })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(skillBead).toBeFocused();

    // Failed skill tool call stays a loud red error stop on the spine.
    emitUpsert({
      id: "user-skill-fail",
      sessionID: session.id,
      role: "user",
      time: { created: baseTime + 900 },
      parts: [{
        kind: "text",
        id: "user-skill-fail:text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Try loading a missing skill." }],
        }],
      }],
    });
    const failedProse = "Could not load missing skill.";
    emitUpsert({
      id: "assistant-skill-fail",
      sessionID: session.id,
      role: "assistant",
      replyTo: "user-skill-fail",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: baseTime + 1000, completed: baseTime + 1200 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [
        {
          kind: "tool",
          id: "part-skill-fail",
          call: {
            tool: "skill",
            callID: "call-skill-fail",
            name: "missing-skill",
            status: "error",
            error: "Skill not found",
            time: { start: baseTime + 1000, end: baseTime + 1100 },
          },
        },
        {
          kind: "text",
          id: "part-skill-fail-prose",
          synthetic: false,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: failedProse }],
          }],
        },
      ],
    });

    const failedReply = page.locator('[data-message="assistant-skill-fail"]');
    await expect(failedReply.getByText(failedProse)).toBeVisible();
    await expect(failedReply.locator('[data-turn-path-kind="skill"]'))
      .toHaveCount(0);
    await expect(failedReply.locator('[data-turn-path-kind="error"]'))
      .toHaveCount(1);
  },
);

test("messages.turn-path-prose-steps-compact-on-first-frame-before-seen", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const socket = await wire(page);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Prose step folds",
  });
  const other = await state.native<{ id: string }>("/session", "POST", {
    title: "Switch away from prose step folds",
  });
  await openSession(state, page, session.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });

  function setHidden(hidden: boolean) {
    return page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: hidden,
      });
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: hidden ? "hidden" : "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  }

  await setHidden(true);
  const seedText = "This finish is still unseen.";
  await state.queue([seedText]);
  await state.product("session.prompt", {
    sessionID: session.id,
    mode: "normal",
    parts: [{ kind: "text", text: "Give me a reply while away." }],
  });
  await settledNativeReply(state, session.id, seedText);
  await expect(page.getByText(seedText, { exact: true })).toBeVisible();
  const status = async () => {
    const { inbox } = await state.product("inbox.get", {});
    return Object.values(inbox.entities ?? {}).find((value) =>
      value.kind === "session" && value.id === session.id
    )?.counts.unseen ?? 0;
  };
  await expect.poll(status).toBe(1);
  let injectedSeq = 0;

  function upsert(message: AssistantMessage) {
    // Native publication can advance while the test is reading the transcript.
    const clock = socket.received.slice().reverse().find((frame) =>
      frame.t === "content" && frame.sessionID === session.id && frame.clock
    )?.clock as ContentClock | undefined;
    if (!clock) throw new Error("Missing content clock for the seed reply");
    injectedSeq = Math.max(clock.seq, injectedSeq) + 1;
    socket.fault({
      t: "content",
      sessionID: session.id,
      clock: { ...clock, seq: injectedSeq },
      event: { op: "message.upsert", message },
    });
    return page.locator(`[data-message="${message.id}"]`);
  }

  const start = Date.now() + 10_000;
  const skillName = "fixture-prose-skill";
  function steps(id: string, at: number): Part[] {
    const calls: ToolCall[] = [
      {
        tool: "skill",
        callID: `${id}:skill`,
        name: skillName,
        output: "Apply the fixture skill.",
        status: "completed",
        time: { start: at, end: at + 500 },
      },
      {
        tool: "read",
        callID: `${id}:read`,
        path: `${state.directory}/prose-fold.txt`,
        loaded: [],
        status: "completed",
        time: { start: at + 500, end: at + 1000 },
      },
      {
        tool: "bash",
        callID: `${id}:bash`,
        command: "true",
        output: "",
        status: "completed",
        time: { start: at + 1000, end: at + 1500 },
      },
      {
        tool: "search",
        callID: `${id}:search`,
        mode: "glob",
        pattern: "*.txt",
        status: "completed",
        time: { start: at + 1500, end: at + 2000 },
      },
    ];
    return calls.map((call) => ({ kind: "tool", id: call.callID, call }));
  }

  function message(
    id: string,
    at: number,
    text: string,
    before: Part[],
    after: Part[] = [],
  ): AssistantMessage {
    return {
      id,
      sessionID: session.id,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: at, completed: at + 2400 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [
        ...before,
        {
          kind: "text",
          id: `${id}:text`,
          synthetic: false,
          blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
        },
        ...after,
      ],
    };
  }

  const answer = "Four steps produced this answer.";
  const reply = upsert(
    message("steps-before", start, answer, steps("before", start)),
  );
  const fold = reply.getByRole("button", { name: "4 steps", exact: true });
  const rows = reply.locator(
    '[data-turn-path-kind="skill"], [data-turn-path-kind="tool"]',
  );
  await expect(reply.getByText(answer)).toBeVisible();
  await openSession(state, page, other.id);
  const seenResult = (frame: Frame, request?: Frame) =>
    frame.t === "request.result" && request?.method === "sessions.seen" &&
    request.params?.sessionID === session.id;
  socket.hold((frame, request) =>
    seenResult(frame, request) ||
    frame.t === "inbox.patch" || frame.t === "inbox.snapshot"
  );
  await setHidden(false);
  await page.evaluate(() => {
    const selector = '[data-message="steps-before"]';
    const firstFrame = new Promise((resolve) => {
      function sample() {
        const reply = document.querySelector(selector);
        if (!reply?.getClientRects().length) {
          requestAnimationFrame(sample);
          return;
        }
        resolve({
          expanded: reply.querySelectorAll(
            '[data-turn-path-kind="skill"], [data-turn-path-kind="tool"]',
          ).length,
          fold: reply.querySelector(".otk-turn-path-fold-toggle")?.getAttribute(
            "aria-expanded",
          ) ?? null,
        });
      }
      requestAnimationFrame(sample);
    });
    Object.assign(window, { firstTurnPathFrame: firstFrame });
  });
  await openSession(state, page, session.id);
  await expect(reply.getByText(answer)).toBeVisible();
  expect.soft(
    await page.evaluate(() =>
      (window as Window & { firstTurnPathFrame?: Promise<unknown> })
        .firstTurnPathFrame
    ),
  ).toEqual({ expanded: 0, fold: "false" });
  await expect.poll(() =>
    socket.held.some(({ frame, request }) => seenResult(frame, request))
  ).toBe(true);
  const replyTop = () =>
    reply.locator('[data-turn-path-kind="reply"]').evaluate((element) =>
      element.getBoundingClientRect().top
    );
  const beforeSeen = await replyTop();
  socket.release();
  await expect.poll(status).toBe(0);
  await expect(fold).toBeVisible();
  await page.evaluate(() =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  );
  const drift = Math.abs(await replyTop() - beforeSeen).toFixed(1);
  console.log(`Turn-path drift after sessions.seen: ${drift} px`);
  expect.soft(drift).toBe("0.0");
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(fold).toHaveAttribute("aria-label", "4 steps");
  await expect(fold.locator(".otk-turn-path-fold-icon")).toBeVisible();
  await expect(fold.locator(".otk-turn-path-fold-fact").first())
    .toHaveAttribute("title", "4 steps");
  await expect(fold.locator(".otk-turn-path-fold-sign")).toHaveCSS(
    "width",
    "16px",
  );
  await expect(fold.locator(".otk-turn-path-fold-plus"))
    .not.toHaveCSS("display", "none");
  await expect(fold.locator(".otk-turn-path-fold-fact")).toHaveText([
    "4",
    "2s",
  ]);
  const badges = fold.locator(".otk-turn-path-fold-badge");
  await expect(badges).toHaveText(["x 1", "x 3"]);
  await expect(badges.nth(0).locator(".otk-turn-path-mark.is-skill svg"))
    .toBeVisible();
  await expect(badges.nth(1).locator(".otk-turn-path-mark.is-tool"))
    .toBeVisible();
  await expect(fold.locator(".otk-fold-card-chevron svg")).toBeVisible();
  await expect(rows).toHaveCount(0);

  const rail = await reply.evaluate((article) => {
    const foldPin = article.querySelector(".otk-turn-path-pin.is-fold-toggle")!;
    const replyPin = article.querySelector(
      '[data-turn-path-kind="reply"] .otk-turn-path-pin',
    )!;
    const a = foldPin.getBoundingClientRect();
    const b = replyPin.getBoundingClientRect();
    return {
      gap: b.top - a.bottom,
      centerDelta: a.left + a.width / 2 - b.left - b.width / 2,
      widths: [
        getComputedStyle(foldPin, "::after"),
        getComputedStyle(replyPin, "::before"),
      ].map((style) =>
        style.display === "none" ? "hidden" : style.borderLeftWidth
      ),
    };
  });
  expect(rail).toEqual({ gap: 0, centerDelta: 0, widths: ["1px", "1px"] });

  const stepCard = await spineAnchor(fold, ".otk-fold-card-surface");
  const replyRow = reply.locator('[data-turn-path-kind="reply"]');
  expectSpineJoin(
    "prose step fold -> reply body",
    stepCard,
    await spineAnchor(replyRow, ".otk-turn-path-body"),
    8,
  );
  expectSpineCenter("closed prose step fold sign", stepCard);
  expectSpineCenter(
    "prose reply first line",
    await spineAnchor(replyRow, ".otk-message-content p"),
  );

  await fold.locator(".otk-turn-path-fold-sign").click();
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(fold.locator(".otk-turn-path-fold-plus"))
    .toHaveCSS("display", "none");
  await expect(rows).toHaveCount(4);
  for (const row of await rows.all()) await expect(row).toBeVisible();
  expectSpineCenter(
    "open prose step fold sign",
    await spineAnchor(fold, ".otk-fold-card-surface"),
  );
  const toolChips = await Promise.all(
    (await reply.locator('[data-turn-path-kind="tool"]').all()).map((row) =>
      spineAnchor(row, ".otk-turn-path-chip")
    ),
  );
  for (const [index, chip] of toolChips.entries()) {
    const name = `visible tool chip ${index + 1}`;
    expectSpineCenter(name, chip);
    const rowHeight = chip.pinBottom - chip.pinTop;
    console.log(`${name}: row height=${rowHeight.toFixed(2)} px`);
    expect.soft(rowHeight, `${name} row height`).toBe(32);
    expect.soft(chip.faceTop - chip.pinTop, `${name} top padding`).toBe(2);
    expect.soft(chip.pinBottom - chip.faceBottom, `${name} bottom padding`)
      .toBe(2);
    if (index > 0) {
      expectSpineJoin(
        `tool chip ${index} -> ${index + 1}`,
        toolChips[index - 1]!,
        chip,
        4,
      );
    }
  }
  const skill = reply.locator(".otk-turn-path-skill-link");
  await expect(skill).toHaveText(skillName);
  const mark = reply.locator(
    '[data-turn-path-kind="skill"] .otk-turn-path-mark',
  );
  await expect(mark).toHaveCSS(
    "color",
    await mark.evaluate((element) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--otk-lamp-finished)";
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }),
  );
  await skill.focus();
  await page.keyboard.press("Escape");
  await expect(fold).toBeFocused();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(0);

  const later = start + 3000;
  const single = upsert(message(
    "one-step",
    later,
    "One step stays on the spine.",
    steps("one", later).slice(1, 2),
  ));
  await expect(single.locator('[data-turn-path-kind="tool"]')).toBeVisible();
  await expect(single.locator(".otk-turn-path-fold-toggle")).toHaveCount(0);

  const afterTime = later + 3000;
  const additionalSteps: Part[] = [
    ...steps("after", afterTime).slice(1, 3),
    {
      kind: "tool",
      id: "after:failed-read",
      call: {
        tool: "read",
        callID: "after:failed-read",
        path: `${state.directory}/missing.txt`,
        loaded: [],
        status: "error",
        error: "File not found.",
        time: { start: afterTime + 1500, end: afterTime + 2000 },
      },
    },
  ];
  const after = upsert(message(
    "steps-after",
    afterTime,
    "The answer precedes its two follow-up steps.",
    [],
    additionalSteps,
  ));
  const afterFold = after.getByRole("button", { name: "2 steps", exact: true });
  await expect(afterFold).toBeVisible();
  await expect(after.locator('[data-turn-path-kind="tool"]')).toHaveCount(0);
  await expect(after.locator('[data-turn-path-kind="error"]')).toBeVisible();
  await afterFold.click();
  await expect(after.locator('[data-turn-path-kind="tool"]')).toHaveCount(2);
  await afterFold.click();
  await expect(after.locator('[data-turn-path-kind="tool"]')).toHaveCount(0);
  await expect(fold).toHaveAttribute("aria-expanded", "false");

  const runningTime = afterTime + 3000;
  const running = upsert({
    ...message(
      "running-steps",
      runningTime,
      "A running reply keeps its steps visible.",
      steps("running", runningTime).slice(1),
    ),
    time: { created: runningTime },
  });
  await expect(running.locator('[data-turn-path-kind="tool"]')).toHaveCount(3);
  await expect(running.locator(".otk-turn-path-fold-toggle")).toHaveCount(0);
});

async function compactTurnFixture(state: TestState, page: Page) {
  await page.setViewportSize({ width: 1440, height: 960 });
  const socket = await wire(page);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Compact turn path",
  });
  await openSession(state, page, session.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  const seed = "A prose turn precedes the compact turn.";
  await state.queue([seed]);
  await prompt(page, "Seed the turn path.");
  const seedID = await settledNativeReply(state, session.id, seed);
  await expect(page.locator(`[data-message="${seedID}"]`).getByText(seed))
    .toBeVisible();
  await expect(page.locator(".otk-response-progress")).toHaveCount(0);
  let sequence = 0;

  function upsert(id: string, at: number, parts: Part[]) {
    const clock = socket.received.slice().reverse().find((frame) =>
      frame.t === "content" && frame.sessionID === session.id && frame.clock
    )?.clock as ContentClock | undefined;
    if (!clock) throw new Error("Missing content clock for the seed reply");
    sequence = Math.max(clock.seq, sequence) + 1;
    const message: AssistantMessage = {
      id,
      sessionID: session.id,
      role: "assistant",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: at, completed: at + 2400 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts,
    };
    socket.fault({
      t: "content",
      sessionID: session.id,
      clock: { ...clock, seq: sequence },
      event: { op: "message.upsert", message },
    });
    return page.locator(`[data-message="${id}"]`);
  }

  return upsert;
}

function compactSkillPart(id: string, name: string, at: number): Part {
  return {
    kind: "tool",
    id,
    call: {
      tool: "skill",
      callID: id,
      name,
      output: `Instructions for ${name}.`,
      status: "completed",
      time: { start: at, end: at + 200 },
    },
  };
}

test("messages.turn-path-compact-skills-keep-individual-previews", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  const upsert = await compactTurnFixture(state, page);
  const start = Date.now() + 10_000;
  const names = ["a", "b", "c"];
  const reply = upsert("compact-skills", start, [
    ...names.map((name, index) =>
      compactSkillPart(`compact-skill-${name}`, name, start + index * 200)
    ),
    {
      kind: "text",
      id: "compact-skill-prose",
      synthetic: false,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text: prose }] }],
    },
  ]);
  const fold = reply.getByRole("button", { name: "3 steps", exact: true });
  await expect(fold).toBeVisible();
  await fold.click();
  const skill = reply.locator('[data-turn-path-kind="skill"]');
  await expect(skill).toHaveCount(1);
  const row = skill.locator(".otk-turn-path-skill-row");
  await expect(row).toHaveText("Load skills a, b, c");
  await expect(row.locator(":scope > button.otk-turn-path-skill-link"))
    .toHaveCount(3);
  expectSpineCenter(
    "coalesced skill icon",
    await spineAnchor(skill, ".otk-turn-path-skill-prefix"),
  );
  for (const name of names) {
    const link = row.getByRole("button", { name, exact: true });
    await link.click();
    const dialog = page.locator('dialog[open][data-dialog="skill-preview"]');
    await expect(dialog.getByRole("heading")).toHaveText(`Skill: ${name}`);
    await expect(dialog.getByText(`Instructions for ${name}.`)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(link).toBeFocused();
  }

  // Constrain the width available to this row so even the short fixture names wrap.
  await row.evaluate((element) => {
    (element as HTMLElement).style.maxInlineSize = "84px";
  });
  const layout = await row.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const prefix = element.querySelector(".otk-turn-path-skill-prefix")!
      .getBoundingClientRect();
    const buttons = Array.from(
      element.querySelectorAll("button"),
      (button) => button.getBoundingClientRect(),
    );
    return {
      wrapped: buttons.some((button) => button.top >= prefix.bottom),
      overflow: Math.max(...buttons.map((button) => button.right)) >
        bounds.right,
    };
  });
  expect(layout).toEqual({ wrapped: true, overflow: false });
  expectSpineCenter(
    "wrapped skill icon on first line",
    await spineAnchor(skill, ".otk-turn-path-skill-prefix"),
  );
});

test("messages.turn-path-single-silent-turn-compacts-without-double-folding", {
  tag: ["@messages"],
}, async ({ state, page }) => {
  const upsert = await compactTurnFixture(state, page);
  const start = Date.now() + 10_000;
  const tools: ToolCall[] = [
    {
      tool: "read",
      callID: "compact-read",
      path: `${state.directory}/compact.txt`,
      loaded: [],
      status: "completed",
      time: { start: start + 600, end: start + 800 },
    },
    {
      tool: "bash",
      callID: "compact-bash",
      command: "true",
      output: "",
      status: "completed",
      time: { start: start + 800, end: start + 1000 },
    },
    {
      tool: "search",
      callID: "compact-search",
      mode: "glob",
      pattern: "*.txt",
      status: "completed",
      time: { start: start + 1000, end: start + 1200 },
    },
  ];
  const reply = upsert("compact-silent", start, [
    ...["a", "b", "c"].map((name, index) =>
      compactSkillPart(`silent-skill-${name}`, name, start + index * 200)
    ),
    ...tools.map((call): Part => ({ kind: "tool", id: call.callID, call })),
    compactSkillPart("silent-skill-d", "d", start + 1200),
  ]);
  const fold = reply.getByRole("button", { name: "7 steps", exact: true });
  const skillRows = reply.locator(".otk-turn-path-skill-row");
  const toolRows = reply.locator('[data-turn-path-kind="tool"]');
  const empty = reply.getByText("No text beyond tool calls.", { exact: true });
  const footer = reply.locator('[data-turn-path-kind="end"]');
  await expect(fold).toBeVisible();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(fold.locator(".otk-turn-path-fold-fact")).toHaveText([
    "7",
    "1.4s",
  ]);
  const skills = fold.getByRole("img", { name: "4 skill loads" });
  await expect(skills).toHaveText("x 4");
  await expect(skills.locator(".otk-turn-path-mark.is-skill svg"))
    .toBeVisible();
  const toolBadge = fold.getByRole("img", { name: "3 tool stops" });
  await expect(toolBadge).toHaveText("x 3");
  await expect(toolBadge.locator(".otk-turn-path-mark.is-tool")).toBeVisible();
  await expect(empty).toHaveCount(0);
  await expect(reply.locator('[data-turn-path-kind="reply"]')).toHaveCount(0);
  await expect(skillRows).toHaveCount(0);
  await expect(toolRows).toHaveCount(0);
  await expect(
    footer.getByRole("button", { name: "build details", exact: true }),
  )
    .toBeVisible();
  expectSpineJoin(
    "single silent step fold -> footer",
    await spineAnchor(fold, ".otk-fold-card-surface"),
    await spineAnchor(footer, ".otk-message-footer"),
    0,
  );
  await fold.click();
  await expect(skillRows).toHaveText(["Load skills a, b, c", "Load skill d"]);
  await expect(toolRows).toHaveCount(3);
  await expect(empty).toHaveCount(0);
  await fold.click();
  await expect(skillRows).toHaveCount(0);

  upsert("second-silent", start + 3000, [
    compactSkillPart("second-silent-skill", "e", start + 3000),
  ]);
  const outer = page.getByRole("button", { name: /^2 silent turns/ });
  await expect(outer).toBeVisible();
  await outer.click();
  await page.getByRole("button", { name: "Turn 1", exact: true }).click();
  await expect(fold).toHaveCount(0);
  await expect(skillRows).toHaveText(["Load skills a, b, c", "Load skill d"]);
  await expect(toolRows).toHaveCount(3);
});

test(
  "messages.turn-path-uniform-reply-end-bounds-plain-and-tool-replies",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Uniform reply end anchor",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    const plainText = "Plain single-call assistant reply.";
    await state.queue([plainText]);
    await prompt(page, "Send a plain reply.");
    await settledNativeReply(state, session.id, plainText);

    const toolText = "Reply after reading a file.";
    await toolScript(state, "read", {
      filePath: `${state.directory}/uniform-end-proof.txt`,
    }, toolText);
    await prompt(page, "Read a file before replying.");
    await settledNativeReply(state, session.id, toolText);

    const plainReply = page.locator("[data-role=assistant]").filter({
      hasText: plainText,
    }).first();
    const toolReply = page.locator("[data-role=assistant]").filter({
      hasText: toolText,
    }).first();
    await expect(plainReply).toBeVisible();
    await expect(toolReply).toBeVisible();

    const plainReplyRow = plainReply.locator('[data-turn-path-kind="reply"]');
    const plainEnd = plainReply.locator('[data-turn-path-kind="end"]');
    const toolEnd = toolReply.locator('[data-turn-path-kind="end"]');
    await expect(plainEnd).toHaveCount(1);
    await expect(toolEnd).toHaveCount(1);

    const plainReplyAnchor = await spineAnchor(
      plainReplyRow,
      ".otk-message-content p",
    );
    const plainEndAnchor = await spineAnchor(plainEnd, ".otk-message-footer");
    expectSpineJoin(
      "plain reply -> passive end",
      plainReplyAnchor,
      plainEndAnchor,
      0,
    );
    expect(plainReplyAnchor.railAfter).toBe("1px");
    expect(plainEndAnchor.railBefore).toBe("1px");
    expect(plainEndAnchor.railAfter).toBe("hidden");

    const plainBeadSpan = plainEnd.locator(
      "span.otk-turn-path-bead.is-passive",
    );
    await expect(plainBeadSpan).toHaveCount(1);
    await expect(plainEnd.locator("button.otk-turn-path-bead")).toHaveCount(0);
    await expect(plainBeadSpan).toHaveAttribute(
      "aria-description",
      /End of reply/,
    );
    await expect(plainBeadSpan).not.toHaveAttribute(
      "aria-description",
      /Work log/,
    );

    const toolBeadButton = toolEnd.locator("button.otk-turn-path-bead");
    await expect(toolBeadButton).toHaveCount(1);
    await expect(toolBeadButton).not.toHaveClass(/\bis-passive\b/);
    await expect(toolBeadButton).toHaveAttribute(
      "aria-label",
      /Turn path -/,
    );

    const markFacts = await page.evaluate(() => {
      const ends = Array.from(
        document.querySelectorAll('[data-turn-path-kind="end"]'),
      );
      const read = (row: Element) => {
        const bead = row.querySelector(".otk-turn-path-bead")!;
        const mark = row.querySelector(".otk-turn-path-mark.is-end")!;
        const rect = mark.getBoundingClientRect();
        const markStyle = getComputedStyle(mark);
        return {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          centerX: rect.left + rect.width / 2,
          bg: markStyle.backgroundColor,
          radius: markStyle.borderRadius,
          cursor: getComputedStyle(bead).cursor,
        };
      };
      return { plain: read(ends[0]!), tool: read(ends[1]!) };
    });
    expect(markFacts.plain.width).toBe(markFacts.tool.width);
    expect(markFacts.plain.height).toBe(markFacts.tool.height);
    expect(markFacts.plain.bg).toBe(markFacts.tool.bg);
    expect(markFacts.plain.radius).toBe(markFacts.tool.radius);
    expect(markFacts.plain.cursor).toBe("default");
    expect(Math.abs(markFacts.plain.centerX - markFacts.tool.centerX))
      .toBeLessThanOrEqual(1);

    await plainBeadSpan.click();
    await expect(workPanel(page)).toHaveCount(0);

    await toolBeadButton.click();
    await expect(workPanel(page)).toBeVisible();
  },
);

test(
  "messages.turn-path-failed-and-retrying-replies-align-end-mark-with-footer",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Failed and retrying reply end alignment",
    });
    await openSession(state, page, session.id, {
      leftCollapsed: false,
      rightCollapsed: true,
    });

    const seedText = "Seed reply for run-status alignment.";
    await state.queue([seedText]);
    await prompt(page, "Seed session clock.");
    await settledNativeReply(state, session.id, seedText);
    await expect(page.locator(".otk-response-progress")).toHaveCount(0);

    let injectedSeq = 0;
    const emitUpsert = (message: Message) => {
      let clock: ContentClock | undefined;
      for (const frame of socket.received) {
        if (
          frame.t === "content" && frame.sessionID === session.id &&
          frame.clock
        ) {
          const next = frame.clock as ContentClock;
          if (!clock || clock.epoch !== next.epoch || next.seq > clock.seq) {
            clock = { ...next };
          }
        }
      }
      if (!clock) throw new Error("Missing content clock");
      injectedSeq = Math.max(clock.seq, injectedSeq) + 1;
      socket.fault({
        t: "content",
        sessionID: session.id,
        clock: { epoch: clock.epoch, seq: injectedSeq },
        event: { op: "message.upsert", message },
      });
    };

    const baseTime = Date.now() + 10_000;

    // 1. Zero-prose failed 1-call reply.
    emitUpsert({
      id: "u-zero-fail",
      sessionID: session.id,
      role: "user",
      time: { created: baseTime },
      parts: [{
        kind: "text",
        id: "u-zero-fail:text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Trigger a zero-prose failure." }],
        }],
      }],
    });
    emitUpsert({
      id: "a-zero-fail",
      sessionID: session.id,
      role: "assistant",
      replyTo: "u-zero-fail",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: baseTime + 100, completed: baseTime + 200 },
      tokens: {
        input: 1,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      runStatus: {
        turnID: "u-zero-fail",
        at: baseTime + 200,
        state: "failed",
        cause: "Provider returned 503 during initial request",
      },
      parts: [],
    });

    // 2. Prose + retrying 1-call reply.
    const retryProse = "Partial prose before transient retry.";
    emitUpsert({
      id: "u-prose-retry",
      sessionID: session.id,
      role: "user",
      time: { created: baseTime + 1000 },
      parts: [{
        kind: "text",
        id: "u-prose-retry:text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: "Trigger a retrying reply with prose." }],
        }],
      }],
    });
    emitUpsert({
      id: "a-prose-retry",
      sessionID: session.id,
      role: "assistant",
      replyTo: "u-prose-retry",
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created: baseTime + 1100 },
      tokens: {
        input: 1,
        output: 5,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      runStatus: {
        turnID: "u-prose-retry",
        at: baseTime + 1200,
        state: "retrying",
        attempt: 2,
        cause: "Rate limited by upstream",
      },
      parts: [{
        kind: "text",
        id: "a-prose-retry:text",
        synthetic: false,
        blocks: [{
          b: "paragraph",
          inline: [{ i: "text", text: retryProse }],
        }],
      }],
    });

    const zeroFail = page.locator('[data-message="a-zero-fail"]');
    await expect(zeroFail.locator('.otk-reply-end [aria-label^="Failed:"]'))
      .toBeVisible();
    await expect(zeroFail.locator('[data-turn-path-kind="reply"]')).toHaveCount(
      0,
    );

    const zeroFailFacts = await zeroFail.evaluate((article) => {
      const endWrapper = article.querySelector(".otk-reply-end")!;
      const statusEl = endWrapper.querySelector('[aria-label^="Failed:"]')!;
      const statusRow = statusEl.closest(".otk-turn-path-row")!;
      const endRow = endWrapper.querySelector('[data-turn-path-kind="end"]')!;
      const endPin = endRow.querySelector(".otk-turn-path-pin")!;
      const endMark = endRow.querySelector(".otk-turn-path-mark.is-end")!;
      const footer = endRow.querySelector(".otk-message-footer")!;
      const markRect = endMark.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const statusRect = statusEl.getBoundingClientRect();
      return {
        statusRowAligned: statusRow.classList.contains("is-aligned"),
        statusHasPassthroughPin: !!statusRow.querySelector(
          ".otk-turn-path-pin.is-passthrough",
        ),
        statusDistinctFromEnd: statusRow !== endRow,
        endHasFirst: endRow.classList.contains("is-first"),
        endHasLast: endRow.classList.contains("is-last"),
        endBeforeDisplay: getComputedStyle(endPin, "::before").display,
        endAfterDisplay: getComputedStyle(endPin, "::after").display,
        markCenterY: markRect.top + markRect.height / 2,
        footerCenterY: footerRect.top + footerRect.height / 2,
        statusCenterY: statusRect.top + statusRect.height / 2,
      };
    });
    expect(zeroFailFacts.statusRowAligned).toBe(true);
    expect(zeroFailFacts.statusHasPassthroughPin).toBe(false);
    expect(zeroFailFacts.statusDistinctFromEnd).toBe(true);
    expect(zeroFailFacts.endHasFirst).toBe(true);
    expect(zeroFailFacts.endHasLast).toBe(true);
    expect(zeroFailFacts.endBeforeDisplay).toBe("none");
    expect(zeroFailFacts.endAfterDisplay).toBe("none");
    expect(
      Math.abs(zeroFailFacts.markCenterY - zeroFailFacts.footerCenterY),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(zeroFailFacts.markCenterY - zeroFailFacts.statusCenterY),
    ).toBeGreaterThan(8);

    const proseRetry = page.locator('[data-message="a-prose-retry"]');
    await expect(proseRetry.getByText(retryProse)).toBeVisible();
    await expect(
      proseRetry.locator('.otk-reply-end [aria-label="Retrying (attempt 2)"]'),
    ).toBeVisible();

    const proseRetryFacts = await proseRetry.evaluate((article) => {
      const replyRow = article.querySelector('[data-turn-path-kind="reply"]')!;
      const replyPin = replyRow.querySelector(".otk-turn-path-pin")!;
      const endWrapper = article.querySelector(".otk-reply-end")!;
      const statusEl = endWrapper.querySelector(
        '[aria-label="Retrying (attempt 2)"]',
      )!;
      const statusRow = statusEl.closest(".otk-turn-path-row")!;
      const statusPin = statusRow.querySelector(
        ".otk-turn-path-pin.is-passthrough",
      );
      const endRow = endWrapper.querySelector('[data-turn-path-kind="end"]')!;
      const endPin = endRow.querySelector(".otk-turn-path-pin")!;
      const endMark = endRow.querySelector(".otk-turn-path-mark.is-end")!;
      const footer = endRow.querySelector(".otk-message-footer")!;
      const replyPinRect = replyPin.getBoundingClientRect();
      const statusPinRect = statusPin?.getBoundingClientRect();
      const endPinRect = endPin.getBoundingClientRect();
      const markRect = endMark.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      return {
        hasPassthroughPin: !!statusPin,
        endHasFirst: endRow.classList.contains("is-first"),
        replyAfterWidth: getComputedStyle(replyPin, "::after").borderLeftWidth,
        endBeforeWidth: getComputedStyle(endPin, "::before").borderLeftWidth,
        gapReplyToStatus: statusPinRect
          ? statusPinRect.top - replyPinRect.bottom
          : NaN,
        gapStatusToEnd: statusPinRect
          ? endPinRect.top - statusPinRect.bottom
          : NaN,
        markCenterY: markRect.top + markRect.height / 2,
        footerCenterY: footerRect.top + footerRect.height / 2,
      };
    });
    expect(proseRetryFacts.hasPassthroughPin).toBe(true);
    expect(proseRetryFacts.endHasFirst).toBe(false);
    expect(proseRetryFacts.replyAfterWidth).toBe("1px");
    expect(proseRetryFacts.endBeforeWidth).toBe("1px");
    expect(Math.abs(proseRetryFacts.gapReplyToStatus)).toBeLessThanOrEqual(1);
    expect(Math.abs(proseRetryFacts.gapStatusToEnd)).toBeLessThanOrEqual(1);
    expect(
      Math.abs(proseRetryFacts.markCenterY - proseRetryFacts.footerCenterY),
    ).toBeLessThanOrEqual(1);
  },
);

test(
  "messages.turn-path-question-slices-and-non-tail-splits-keep-unified-spine",
  {
    tag: ["@messages"],
  },
  async ({ state, page }) => {
    await page.setViewportSize({ width: 1440, height: 1200 });
    const socket = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Question slices and non-tail splits",
    });

    const isSessionPageChunk = (frame: {
      t: string;
      data?: unknown;
    }): boolean => {
      if (frame.t !== "load.chunk") return false;
      const data = frame.data as {
        kind?: string;
        page?: { sessionID?: string };
      } | undefined;
      return data?.kind === "message-page" &&
        data.page?.sessionID === session.id;
    };
    socket.hold((frame, request) =>
      isSessionPageChunk(frame) ||
      (frame.t === "request.result" &&
        request?.method === "session.messages" &&
        request.params?.sessionID === session.id)
    );
    await page.goto(`${state.url}/#/local/${session.id}`);
    await expect.poll(() =>
      socket.held.some(({ frame }) => isSessionPageChunk(frame))
    ).toBe(true);

    const t0 = Date.now() - 20_000;
    const textBlock = (text: string) => [{
      b: "paragraph" as const,
      inline: [{ i: "text" as const, text }],
    }];
    const makeUser = (id: string, created: number, text: string): Message => ({
      id,
      sessionID: session.id,
      role: "user",
      time: { created },
      parts: [{
        kind: "text",
        id: `${id}:text`,
        synthetic: false,
        blocks: textBlock(text),
      }],
    });
    const makeAssistant = (
      id: string,
      replyTo: string,
      created: number,
      parts: Part[],
    ): AssistantMessage => ({
      id,
      sessionID: session.id,
      role: "assistant",
      replyTo,
      agent: "build",
      model: { provider: "fixture", model: "scripted" },
      time: { created, completed: created + 100 },
      tokens: {
        input: 1,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts,
    });
    const settledQuestionPart = (
      id: string,
      callID: string,
      question: string,
      answer: string,
      at: number,
    ): Part => ({
      kind: "tool",
      id,
      call: {
        tool: "question",
        callID,
        status: "completed",
        time: { start: at, end: at + 50 },
        questions: [{
          text: question,
          options: [{ label: answer, description: "Choose option" }],
          answer: [answer],
        }],
      },
    });

    const items: Message[] = [
      // (a) Multi-slice question turn: slice 0 zero-prose settled question, slice 1 prose continuation.
      makeUser("u-q-multi", t0, "Run multi-slice question turn."),
      makeAssistant("a-q-s0", "u-q-multi", t0 + 100, [
        settledQuestionPart(
          "p-q-multi",
          "call-q-multi",
          "Proceed with unified spine?",
          "Yes, unify it",
          t0 + 120,
        ),
      ]),
      makeAssistant("a-q-s1", "u-q-multi", t0 + 300, [{
        kind: "text",
        id: "p-q-s1:text",
        synthetic: false,
        blocks: textBlock("Continued after multi-slice question."),
      }]),

      // (b) Single-slice prose + settled question turn.
      makeUser("u-q-single", t0 + 1000, "Run single-slice prose + question."),
      makeAssistant("a-q-single", "u-q-single", t0 + 1100, [
        {
          kind: "text",
          id: "p-q-single:text",
          synthetic: false,
          blocks: textBlock("Checking preference before finishing."),
        },
        settledQuestionPart(
          "p-q-single-tool",
          "call-q-single",
          "Keep passive end square?",
          "Always",
          t0 + 1150,
        ),
      ]),

      // (c) Non-tail split assistant slice without WorkStrip (separated by compaction boundary).
      makeUser("u-split", t0 + 2000, "Run split assistant turn."),
      makeAssistant("a-split-0", "u-split", t0 + 2100, [{
        kind: "text",
        id: "p-split-0:text",
        synthetic: false,
        blocks: textBlock("First non-tail split slice without work strip."),
      }]),
      {
        id: "cmp-split",
        sessionID: session.id,
        role: "context",
        time: { created: t0 + 2200 },
        parts: [{
          kind: "external",
          id: "cmp-split:record",
          name: "fixture/compaction",
          activity: {
            kindLabel: "Compaction",
            title: "Context compacted",
            layout: "boundary",
            category: "compaction",
            tone: "normal",
          },
        }],
      },
      makeAssistant("a-split-1", "u-split", t0 + 2300, [{
        kind: "text",
        id: "p-split-1:text",
        synthetic: false,
        blocks: textBlock("Final tail split slice."),
      }]),
    ];

    const questionTurns: QuestionTurnBoundary[] = [
      {
        turnID: "u-q-multi",
        firstID: "a-q-s0",
        lastID: "a-q-s0",
        calls: ["call-q-multi"],
      },
      {
        turnID: "u-q-multi",
        firstID: "a-q-s1",
        lastID: "a-q-s1",
        calls: [],
      },
      {
        turnID: "u-q-single",
        firstID: "a-q-single",
        lastID: "a-q-single",
        calls: ["call-q-single"],
      },
    ];

    const heldIndex = socket.held.findIndex(({ frame }) =>
      isSessionPageChunk(frame)
    );
    const held = socket.held.splice(heldIndex, 1)[0]!;
    const initChunk = held.frame as {
      t: "load.chunk";
      data: {
        kind: "message-page";
        page: {
          sessionID: string;
          items: Message[];
          questionTurns?: readonly QuestionTurnBoundary[];
          [key: string]: unknown;
        };
      };
      [key: string]: unknown;
    };
    socket.fault({
      ...initChunk,
      data: {
        ...initChunk.data,
        page: {
          ...initChunk.data.page,
          items,
          questionTurns,
          bodies: undefined,
        },
      },
    });
    for (const item of socket.held.splice(0)) {
      if (
        item.frame.t === "request.result" &&
        item.request?.method === "session.messages" &&
        item.request.params?.sessionID === session.id
      ) {
        const result = item.frame.result as {
          items?: Message[];
          [key: string]: unknown;
        } | undefined;
        if (result && Array.isArray(result.items)) {
          socket.fault({
            ...item.frame,
            result: {
              ...result,
              items,
              questionTurns,
              bodies: undefined,
            },
          });
          continue;
        }
      }
      item.deliver();
    }
    socket.release();

    const slice0 = page.locator('[data-message="a-q-s0"]');
    const slice1 = page.locator('[data-message="a-q-s1"]');
    const singleSlice = page.locator('[data-message="a-q-single"]');
    const splitNonTail = page.locator('[data-message="a-split-0"]');
    const splitTail = page.locator('[data-message="a-split-1"]');

    await expect(slice0.getByText("Proceed with unified spine?")).toBeVisible();
    await expect(
      slice1.getByText("Continued after multi-slice question."),
    ).toBeVisible();
    await expect(
      singleSlice.getByText("Keep passive end square?"),
    ).toBeVisible();
    await expect(
      splitNonTail.getByText("First non-tail split slice without work strip."),
    ).toBeVisible();
    await expect(splitTail.getByText("Final tail split slice.")).toBeVisible();

    // (a) Multi-slice question turn checks.
    await expect(slice0.locator(".otk-message-footer")).toHaveCount(0);
    await expect(slice0.locator('[data-turn-path-kind="end"]')).toHaveCount(0);
    await expect(slice0.locator('[data-turn-path-kind="reply"]')).toHaveCount(
      0,
    );
    await expect(slice0.locator(".otk-question-record")).toHaveCount(0);

    const multiFacts = await page.evaluate(() => {
      const s0 = document.querySelector('[data-message="a-q-s0"]')!;
      const s1 = document.querySelector('[data-message="a-q-s1"]')!;
      const qRow = s0.querySelector(".otk-question-call-record")!;
      const qPin = qRow.querySelector(".otk-turn-path-pin")!;
      const qGlyph = qRow.querySelector(".otk-question-spine-glyph")!;
      const qBody = qRow.querySelector(".otk-turn-path-body")!;
      const s1Reply = s1.querySelector('[data-turn-path-kind="reply"]')!;
      const s1ReplyPin = s1Reply.querySelector(".otk-turn-path-pin")!;
      const s1End = s1.querySelector('[data-turn-path-kind="end"]')!;
      const s1EndMark = s1End.querySelector(".otk-turn-path-mark.is-end")!;
      const s1Footer = s1End.querySelector(".otk-message-footer")!;
      const qPinRect = qPin.getBoundingClientRect();
      const s1PinRect = s1ReplyPin.getBoundingClientRect();
      const markRect = s1EndMark.getBoundingClientRect();
      const footerRect = s1Footer.getBoundingClientRect();
      const bodyStyle = getComputedStyle(qBody);
      return {
        qHasFirst: qRow.classList.contains("is-first"),
        qHasLast: qRow.classList.contains("is-last"),
        qHasTailMessage: qRow.classList.contains("is-tail-message"),
        qBeforeDisplay: getComputedStyle(qPin, "::before").display,
        qAfterDisplay: getComputedStyle(qPin, "::after").display,
        glyphZIndex: getComputedStyle(qGlyph).zIndex,
        padTop: parseFloat(bodyStyle.paddingTop),
        padBottom: parseFloat(bodyStyle.paddingBottom),
        sliceRailGap: s1PinRect.top - qPinRect.bottom,
        sliceRailXDiff: Math.abs(
          (qPinRect.left + qPinRect.width / 2) -
            (s1PinRect.left + s1PinRect.width / 2),
        ),
        s1ReplyHasFirst: s1Reply.classList.contains("is-first"),
        s1EndAlignDiff: Math.abs(
          (markRect.top + markRect.height / 2) -
            (footerRect.top + footerRect.height / 2),
        ),
      };
    });
    expect(multiFacts.qHasFirst).toBe(true);
    expect(multiFacts.qHasLast).toBe(false);
    expect(multiFacts.qHasTailMessage).toBe(true);
    expect(multiFacts.qBeforeDisplay).toBe("none");
    expect(multiFacts.qAfterDisplay).not.toBe("none");
    expect(multiFacts.glyphZIndex).toBe("1");
    expect(multiFacts.padTop).toBeGreaterThan(0);
    expect(multiFacts.padBottom).toBeGreaterThan(0);
    expect(Math.abs(multiFacts.sliceRailGap)).toBeLessThanOrEqual(1);
    expect(multiFacts.sliceRailXDiff).toBeLessThanOrEqual(1);
    expect(multiFacts.s1ReplyHasFirst).toBe(false);
    expect(multiFacts.s1EndAlignDiff).toBeLessThanOrEqual(1);

    // (b) Single-slice prose + settled question turn checks.
    const singleFacts = await singleSlice.evaluate((article) => {
      const qRow = article.querySelector(".otk-question-call-record")!;
      const qGlyph = qRow.querySelector(".otk-question-spine-glyph")!;
      const qBody = qRow.querySelector(".otk-turn-path-body")!;
      const bodyStyle = getComputedStyle(qBody);
      const pins = Array.from(article.querySelectorAll(".otk-turn-path-pin"))
        .map((pin) => pin.getBoundingClientRect());
      const adjacentGaps = pins.slice(1).map((rect, index) =>
        Math.abs(rect.top - pins[index]!.bottom)
      );
      return {
        qHasFirst: qRow.classList.contains("is-first"),
        qHasLast: qRow.classList.contains("is-last"),
        glyphZIndex: getComputedStyle(qGlyph).zIndex,
        padTop: parseFloat(bodyStyle.paddingTop),
        padBottom: parseFloat(bodyStyle.paddingBottom),
        pinCount: pins.length,
        maxAdjacentGap: Math.max(...adjacentGaps),
      };
    });
    expect(singleFacts.qHasFirst).toBe(false);
    expect(singleFacts.qHasLast).toBe(false);
    expect(singleFacts.glyphZIndex).toBe("1");
    expect(singleFacts.padTop).toBeGreaterThan(0);
    expect(singleFacts.padTop).toBe(singleFacts.padBottom);
    expect(singleFacts.pinCount).toBeGreaterThanOrEqual(3);
    expect(singleFacts.maxAdjacentGap).toBeLessThanOrEqual(1);

    // (c) Non-tail split slice without WorkStrip leaks zero stray end squares or footers.
    await expect(splitNonTail.locator('[data-turn-path-kind="end"]'))
      .toHaveCount(0);
    await expect(splitNonTail.locator(".otk-message-footer")).toHaveCount(0);
    await expect(splitTail.locator('[data-turn-path-kind="end"]')).toHaveCount(
      1,
    );
    await expect(splitTail.locator(".otk-message-footer")).toHaveCount(1);
  },
);
