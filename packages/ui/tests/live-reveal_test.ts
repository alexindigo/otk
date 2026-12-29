// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { Block, Inline } from "@otk/protocol";
import {
  computeRevealStep,
  countBlocksText,
  countInlineText,
  createLiveRevealController,
  pendingRevealLength,
  prefersReducedMotion,
  reconcilePendingAdvance,
  resolveLiveEdgeBlocks,
  type RevealRateState,
  sliceBlocksForReveal,
  sliceInlinesForReveal,
  slicePendingForReveal,
  snapLiveRevealBoundary,
  snapRevealBoundary,
} from "../features/live-reveal.ts";

function paragraph(text: string): Block {
  return { b: "paragraph", inline: [{ i: "text", text }] };
}
function rateState(revealedLength = 0): RevealRateState {
  return {
    revealedLength,
    lastArrivalMs: 0,
    lastTargetLength: revealedLength,
    smoothedCharsPerMs: 0,
    lastFrameMs: 0,
  };
}
function clock(reduced = false, snap?: (chars: number) => number) {
  let now = 0, id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const values: { chars: number; animate: boolean }[] = [];
  const controller = createLiveRevealController({
    publish: (chars, animate) => values.push({ chars, animate }),
    request: (callback) => (frames.set(++id, callback), id),
    cancel: (handle) => frames.delete(handle),
    now: () => now,
    reducedMotion: () => reduced,
    snap,
  });
  return {
    controller,
    frames,
    values,
    reduce() {
      reduced = true;
    },
    frame(ms = 16) {
      now += ms;
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(now));
    },
  };
}
function inlineVariants(): Inline[] {
  return [
    { i: "text", text: "a" },
    { i: "strong", inline: [{ i: "text", text: "b" }] },
    { i: "em", inline: [{ i: "text", text: "c" }] },
    { i: "del", inline: [{ i: "text", text: "d" }] },
    { i: "code", text: "e" },
    {
      i: "link",
      href: "https://example.com",
      inline: [{ i: "text", text: "f" }],
    },
    { i: "image", src: "image.png", alt: "not paced by alt length" },
    { i: "break" },
  ];
}
function blockVariants(): Block[] {
  return [
    paragraph("a"),
    { b: "heading", level: 2, inline: [{ i: "text", text: "b" }] },
    { b: "code", lang: "js", text: "c" },
    {
      b: "list",
      ordered: true,
      start: 3,
      items: [{ task: true, checked: true, blocks: [paragraph("d")] }],
    },
    { b: "quote", blocks: [paragraph("e")] },
    {
      b: "table",
      align: ["center"],
      header: [[{ i: "text", text: "f" }]],
      rows: [[[{ i: "text", text: "g" }]]],
    },
    { b: "rule" },
  ];
}

Deno.test("snapRevealBoundary clamps, completes words and delimiter runs, and preserves surrogate pairs", () => {
  assertEquals(snapRevealBoundary("hello world", -5), 0);
  assertEquals(snapRevealBoundary("hello world", 2), 5);
  assertEquals(snapRevealBoundary("hello world", 99), 11);
  assertEquals(snapRevealBoundary("a **bold**", 3), 4);
  assertEquals(snapRevealBoundary("```js", 1), 3);
  assertEquals(snapRevealBoundary("### title", 1), 3);
  assertEquals(snapRevealBoundary("a\uD83D\uDE00b", 2), 3);
  assertEquals(snapRevealBoundary("x".repeat(100), 1), 25);
  assertEquals(slicePendingForReveal("hello world", 2), "hello");
  assertEquals(
    slicePendingForReveal("**exact**\r\n\uD83D\uDE00", 999),
    "**exact**\r\n\uD83D\uDE00",
  );
});

Deno.test("countInlineText and countBlocksText cover every protocol variant including atomic nontext units", () => {
  assertEquals(countInlineText(inlineVariants()), 8);
  assertEquals(countBlocksText(blockVariants()), 8);
  assertEquals(countInlineText([]), 0);
  assertEquals(countBlocksText([]), 0);
});

Deno.test("pendingRevealLength counts only visible AST units and a missing-AST literal fallback", () => {
  assertEquals(pendingRevealLength({ allBlocks: [] }), 0);
  assertEquals(
    pendingRevealLength({ allBlocks: [], pending: { from: 0, text: "   " } }),
    0,
  );
  assertEquals(
    pendingRevealLength({
      allBlocks: [],
      pending: { from: 0, text: "**literal**" },
    }),
    11,
  );
  assertEquals(
    pendingRevealLength({
      allBlocks: [{ b: "code", text: "" }],
      pending: { from: 0, text: "```js" },
    }),
    0,
  );
  assertEquals(
    pendingRevealLength({
      allBlocks: blockVariants(),
      pending: { from: 1, text: "syntax" },
    }),
    7,
  );
});

Deno.test("snapLiveRevealBoundary advances by rendered leaf boundaries for both AST and literal fallback", () => {
  assertEquals(
    snapLiveRevealBoundary({
      allBlocks: [paragraph("hello world")],
      pending: { from: 0, text: "hello world" },
    }, 2),
    5,
  );
  assertEquals(
    snapLiveRevealBoundary({
      allBlocks: [],
      pending: { from: 0, text: "hello world" },
    }, 2),
    5,
  );
  assertEquals(snapLiveRevealBoundary({ allBlocks: [] }, 100), 0);
});

Deno.test("sliceInlinesForReveal preserves all inline kinds and atomic units without mutating input", () => {
  const items = inlineVariants();
  const original = structuredClone(items);
  for (let chars = 0; chars <= 8; chars++) {
    const budget = { remaining: chars };
    assertEquals(sliceInlinesForReveal(items, budget), items.slice(0, chars));
    assertEquals(budget.remaining, 0);
  }
  assertEquals(items, original);
  const nested: Inline[] = [{
    i: "link",
    href: "/a",
    inline: [{ i: "strong", inline: [{ i: "text", text: "hello world" }] }],
  }];
  assertEquals(sliceInlinesForReveal(nested, { remaining: 2 }), [{
    i: "link",
    href: "/a",
    inline: [{ i: "strong", inline: [{ i: "text", text: "hello" }] }],
  }]);
  assertEquals(
    sliceInlinesForReveal([{ i: "code", text: "a\uD83D\uDE00b" }], {
      remaining: 2,
    }),
    [{ i: "code", text: "a\uD83D\uDE00" }],
  );
  assertEquals(
    sliceInlinesForReveal([{ i: "em", inline: [] }, { i: "text", text: "" }], {
      remaining: 1,
    }),
    [],
  );
});

Deno.test("sliceBlocksForReveal covers every block variant with stable full-prefix identity", () => {
  const blocks = blockVariants();
  const original = structuredClone(blocks);
  assertEquals(sliceBlocksForReveal(blocks, 0), []);
  assertEquals(sliceBlocksForReveal(blocks, -10), []);
  assertEquals(sliceBlocksForReveal(blocks, 999), blocks);
  for (let chars = 1; chars <= 8; chars++) {
    const clipped = sliceBlocksForReveal(blocks, chars);
    assertEquals(countBlocksText(clipped), chars);
    assertStrictEquals(clipped[0], blocks[0]);
  }
  assertEquals(blocks, original);
  const partial: Block[] = [
    { b: "heading", level: 3, inline: [{ i: "text", text: "hello world" }] },
    { b: "code", lang: "js", text: "hello world" },
    {
      b: "list",
      ordered: true,
      start: 2,
      items: [
        { task: true, checked: false, blocks: [paragraph("hello world")] },
        { blocks: [paragraph("never yet")] },
      ],
    },
    { b: "quote", blocks: [paragraph("hello world"), paragraph("never yet")] },
    {
      b: "table",
      align: ["left", "right"],
      header: [
        [{ i: "text", text: "hello world" }],
        [{ i: "text", text: "other" }],
      ],
      rows: [[[{ i: "text", text: "row one" }], []], [[{
        i: "text",
        text: "row two",
      }], []]],
    },
  ];
  for (const block of partial) {
    const clipped = sliceBlocksForReveal([block], 2);
    assertEquals(clipped[0].b, block.b);
    assertEquals(countBlocksText(clipped), 5);
  }
  const table = partial[4];
  assert(table.b === "table");
  assertEquals(sliceBlocksForReveal([table], 18)[0], {
    ...table,
    rows: [[[{ i: "text", text: "row" }], []]],
  });
  assertEquals(sliceBlocksForReveal([paragraph("a\uD83D\uDE00b")], 2), [
    paragraph("a\uD83D\uDE00"),
  ]);
});

Deno.test("computeRevealStep adapts arrival rate, catches bursts monotonically and resets shrink", () => {
  let state = rateState();
  const first = computeRevealStep(state, 500, 16, { streaming: true });
  assert(first.nextLength > 0 && first.nextLength < 500);
  assert(first.nextState.smoothedCharsPerMs > 0);
  state = first.nextState;
  for (let now = 32; state.revealedLength < 500; now += 16) {
    const step = computeRevealStep(state, 500, now, { streaming: true });
    assert(step.nextLength >= state.revealedLength && step.nextLength <= 500);
    state = step.nextState;
  }
  assertEquals(computeRevealStep(state, 3, 500).nextLength, 3);
  assertEquals(
    computeRevealStep(rateState(), 500, 16, { reducedMotion: true }).done,
    true,
  );
});

Deno.test("terminal reveal drains at its final boundary and tiny tails land directly", () => {
  let state = rateState(10);
  for (const now of [0, 30, 60, 90]) {
    const step = computeRevealStep(state, 100, now, { streaming: false });
    assertEquals(step.done, now === 90);
    state = step.nextState;
  }
  assertEquals(state.revealedLength, 100);
  assertEquals(
    computeRevealStep(rateState(98), 100, 0, { streaming: false }).done,
    true,
  );
});

Deno.test("pending advance subtracts settled AST characters when line one settles and line two grows", () => {
  const first = paragraph("line one");
  const previous = {
    allBlocks: [first, paragraph("line two")],
    pending: { from: 0, text: "line one\n\nline two" },
  };
  const next = {
    allBlocks: [first, paragraph("line two plus new text")],
    pending: { from: 1, text: "line two plus new text" },
  };
  assertEquals(reconcilePendingAdvance(previous, next, 16), 8);
  // The old budget 10 snapped to the full word "line" in the second paragraph.
  assertEquals(reconcilePendingAdvance(previous, next, 10), 4);
  assertEquals(reconcilePendingAdvance(previous, next, 3), 0);
  assertEquals(reconcilePendingAdvance(previous, { allBlocks: [] }, 16), 0);
  assertEquals(reconcilePendingAdvance(undefined, next, 0), 0);
  assertEquals(
    reconcilePendingAdvance(previous, {
      ...next,
      pending: { from: 0, text: "replacement" },
    }, 16),
    30,
  );
  assertEquals(reconcilePendingAdvance(next, previous, 1), 16);
  assertEquals(
    reconcilePendingAdvance(previous, {
      ...previous,
      allBlocks: [first, paragraph("line two plus")],
    }, 16),
    16,
  );
});

Deno.test("resolveLiveEdgeBlocks reuses caught-up parsed objects, clips AST formatting, and supports defensive literal fallback", () => {
  const blocks = blockVariants();
  const pending = { from: 1, text: "not reparsed Markdown" };
  const caught = resolveLiveEdgeBlocks({
    allBlocks: blocks,
    pending,
    revealedChars: 7,
    streaming: true,
  });
  assertStrictEquals(caught.settled[0], blocks[0]);
  blocks.slice(1).forEach((block, i) =>
    assertStrictEquals(caught.liveEdge[i], block)
  );
  const paced = resolveLiveEdgeBlocks({
    allBlocks: blocks,
    pending,
    revealedChars: 1,
    streaming: true,
  });
  assertEquals(paced.liveEdge, [blocks[1]]);
  const terminal = resolveLiveEdgeBlocks({
    allBlocks: blocks,
    pending,
    revealedChars: 0,
    streaming: false,
  });
  assertStrictEquals(terminal.liveEdge[0], blocks[1]);
  const historical = resolveLiveEdgeBlocks({
    allBlocks: blocks,
    revealedChars: 0,
    streaming: false,
  });
  assertStrictEquals(historical.settled, blocks);
  assertEquals(historical.hasLiveEdge, false);
  assertEquals(
    resolveLiveEdgeBlocks({
      allBlocks: blocks,
      pending,
      revealedChars: 0,
      streaming: true,
    }).hasLiveEdge,
    false,
  );
  assertEquals(
    resolveLiveEdgeBlocks({
      allBlocks: [],
      pending: { from: 0, text: "**literal**" },
      revealedChars: 99,
      streaming: true,
    }).liveEdge,
    [paragraph("**literal**")],
  );
  assertEquals(
    resolveLiveEdgeBlocks({
      allBlocks: [],
      pending: { from: 0, text: "   " },
      revealedChars: 99,
      streaming: true,
    }).hasLiveEdge,
    false,
  );
});

Deno.test("prefersReducedMotion reads the media preference and supports absent matchMedia", () => {
  assertEquals(
    prefersReducedMotion((query) =>
      ({ matches: query.includes("reduce") }) as MediaQueryList
    ),
    true,
  );
  assertEquals(
    prefersReducedMotion(() => ({ matches: false }) as MediaQueryList),
    false,
  );
  assertEquals(prefersReducedMotion(), false);
});

Deno.test("controller lands initial history, snapshot and cached mounts without frames or animation", () => {
  for (const streaming of [true, false]) {
    const c = clock();
    c.controller.update(50, streaming);
    assertEquals(c.values, [{ chars: 50, animate: false }]);
    assertEquals(c.frames.size, 0);
  }
});

Deno.test("controller paces mounted growth with one frame lease and zero idle callbacks", () => {
  const c = clock();
  c.controller.update(8, true);
  c.controller.update(500, true);
  c.controller.update(500, true);
  assertEquals(c.frames.size, 1);
  c.frame();
  assert(c.values.at(-1)!.chars < 500);
  let frames = 0;
  while (c.frames.size && frames++ < 200) c.frame();
  assertEquals(c.values.at(-1)!.chars, 500);
  assertEquals(c.frames.size, 0);
  const count = c.values.length;
  c.frame();
  assertEquals(c.values.length, count);
  c.controller.update(3, true);
  assertEquals(c.values.at(-1), { chars: 3, animate: false });
  assertEquals(c.frames.size, 0);
});

Deno.test("controller stops on the snapped visible boundary rather than scheduling invisible frames", () => {
  const c = clock(false, (chars) => snapRevealBoundary("seed hello", chars));
  c.controller.update(5, true);
  c.controller.update(10, true);
  c.frame();
  assertEquals(c.values.at(-1)!.chars, 10);
  assertEquals(c.frames.size, 0);
});

Deno.test("controller pending advance preserves visible tail baseline in a same-publication append", () => {
  const c = clock();
  c.controller.update(16, true);
  c.controller.update(100, true, 8);
  assertEquals(c.values.at(-1)!.chars, 8);
  c.frame();
  assert(c.values.at(-1)!.chars >= 8);
  c.controller.clear();
  assertEquals(c.frames.size, 0);
});

Deno.test("controller terminal drain, clear and changed motion preference leave no pending frames", () => {
  const c = clock();
  c.controller.update(0, true);
  c.controller.update(500, true);
  c.frame();
  c.controller.update(500, false);
  for (let frame = 0; frame < 3; frame++) c.frame(30);
  assertEquals(c.values.at(-1), { chars: 500, animate: false });
  assertEquals(c.frames.size, 0);
  c.controller.update(1000, false);
  assertEquals(c.frames.size, 0);
  c.controller.update(1500, true);
  c.reduce();
  c.frame();
  assertEquals(c.values.at(-1), { chars: 1500, animate: false });
  assertEquals(c.frames.size, 0);
  c.controller.clear();
});

Deno.test("reduced-motion growth lands immediately without fake typing", () => {
  const c = clock(true);
  c.controller.update(3, true);
  c.controller.update(7, true);
  assertEquals(c.values.at(-1), { chars: 7, animate: false });
  assertEquals(c.frames.size, 0);
});
