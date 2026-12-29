// SPDX-License-Identifier: LGPL-3.0-only
import {
  type Block,
  type Inline,
  type PendingMarkdown,
  promptTextBlocks,
} from "@otk/protocol";

export interface RevealRateState {
  revealedLength: number;
  lastArrivalMs: number;
  lastTargetLength: number;
  smoothedCharsPerMs: number;
  lastFrameMs: number;
  draining?: { since: number; length: number };
}
export interface RevealStepOptions {
  streaming?: boolean;
  reducedMotion?: boolean;
}

/** Prefer whole words and delimiter runs, without scanning an unbounded token. */
export function snapRevealBoundary(text: string, target: number): number {
  let end = Math.max(0, Math.min(text.length, Math.floor(target)));
  const limit = Math.min(text.length, end + 24);
  while (
    end < limit && end > 0 &&
    /[\p{L}\p{N}_]/u.test(text[end - 1]) &&
    /[\p{L}\p{N}_]/u.test(text[end])
  ) end++;
  while (
    end < text.length && end > 0 &&
    /[*`#_~]/.test(text[end]) && text[end] === text[end - 1]
  ) end++;
  if (
    end > 0 && end < text.length &&
    /[\uD800-\uDBFF]/.test(text[end - 1])
  ) end++;
  return end;
}

/** Arrival-rate EMA plus proportional catch-up; no clocks or timers are owned here. */
export function computeRevealStep(
  state: RevealRateState,
  targetLength: number,
  nowMs: number,
  options: RevealStepOptions = {},
) {
  const nextState = { ...state, lastFrameMs: nowMs };
  if (targetLength !== state.lastTargetLength) {
    const arrivalDt = Math.max(16, Math.min(250, nowMs - state.lastArrivalMs));
    const rate = Math.max(0, targetLength - state.lastTargetLength) / arrivalDt;
    nextState.smoothedCharsPerMs = state.smoothedCharsPerMs * 0.65 +
      rate * 0.35;
    nextState.lastArrivalMs = nowMs;
    nextState.lastTargetLength = targetLength;
  }
  let nextLength = targetLength;
  const backlog = targetLength - state.revealedLength;
  if (!options.reducedMotion && backlog > 0) {
    if (options.streaming === false) {
      const drain = nextState.draining ??= {
        since: state.lastFrameMs,
        length: state.revealedLength,
      };
      const progress = Math.min(1, Math.max(0, (nowMs - drain.since) / 90));
      nextLength = backlog <= 4 ? targetLength : Math.max(
        state.revealedLength,
        Math.floor(drain.length + (targetLength - drain.length) * progress),
      );
    } else {
      nextState.draining = undefined;
      const dt = Math.max(0, Math.min(64, nowMs - state.lastFrameMs));
      const rate = Math.max(0.025, nextState.smoothedCharsPerMs) +
        backlog / 180;
      nextLength = Math.min(
        targetLength,
        state.revealedLength + Math.max(1, Math.floor(dt * rate)),
      );
    }
  }
  nextState.revealedLength = nextLength;
  return { nextLength, nextState, done: nextLength === targetLength };
}

export function slicePendingForReveal(
  fullText: string,
  revealedLength: number,
) {
  return fullText.slice(0, snapRevealBoundary(fullText, revealedLength));
}

export function countInlineText(inlines: readonly Inline[]): number {
  return inlines.reduce((total, item) => {
    switch (item.i) {
      case "text":
      case "code":
        return total + item.text.length;
      case "strong":
      case "em":
      case "del":
      case "link":
        return total + countInlineText(item.inline);
      case "image":
      case "break":
        return total + 1;
    }
  }, 0);
}

export function countBlocksText(blocks: readonly Block[]): number {
  return blocks.reduce((total, block) => {
    switch (block.b) {
      case "paragraph":
      case "heading":
        return total + countInlineText(block.inline);
      case "code":
        return total + block.text.length;
      case "list":
        return total +
          block.items.reduce(
            (sum, item) => sum + countBlocksText(item.blocks),
            0,
          );
      case "quote":
        return total + countBlocksText(block.blocks);
      case "table":
        return total +
          [...block.header, ...block.rows.flat()].reduce(
            (sum, cell) => sum + countInlineText(cell),
            0,
          );
      case "rule":
        return total + 1;
    }
  }, 0);
}

/** The budget is consumed by actual snapped characters, never by Markdown syntax. */
export function sliceInlinesForReveal(
  inlines: readonly Inline[],
  budget: { remaining: number },
): Inline[] {
  const result: Inline[] = [];
  for (const item of inlines) {
    if (budget.remaining <= 0) break;
    switch (item.i) {
      case "text":
      case "code": {
        const text = slicePendingForReveal(item.text, budget.remaining);
        budget.remaining -= text.length;
        if (text) result.push(text === item.text ? item : { ...item, text });
        break;
      }
      case "strong":
      case "em":
      case "del":
      case "link": {
        const inline = sliceInlinesForReveal(item.inline, budget);
        if (inline.length) result.push({ ...item, inline });
        break;
      }
      case "image":
      case "break":
        result.push(item);
        budget.remaining--;
    }
  }
  return result;
}

function sliceBlockTree(
  blocks: readonly Block[],
  budget: { remaining: number },
): Block[] {
  const result: Block[] = [];
  for (const block of blocks) {
    if (budget.remaining <= 0) break;
    const count = countBlocksText([block]);
    if (count <= budget.remaining) {
      result.push(block);
      budget.remaining -= count;
      continue;
    }
    switch (block.b) {
      case "paragraph":
      case "heading": {
        const inline = sliceInlinesForReveal(block.inline, budget);
        if (inline.length) result.push({ ...block, inline });
        break;
      }
      case "code": {
        const text = slicePendingForReveal(block.text, budget.remaining);
        budget.remaining -= text.length;
        if (text) result.push({ ...block, text });
        break;
      }
      case "list": {
        const items: (typeof block.items)[number][] = [];
        for (const item of block.items) {
          if (budget.remaining <= 0) break;
          const blocks = sliceBlockTree(item.blocks, budget);
          if (blocks.length) items.push({ ...item, blocks });
        }
        if (items.length) result.push({ ...block, items });
        break;
      }
      case "quote": {
        const blocks = sliceBlockTree(block.blocks, budget);
        if (blocks.length) result.push({ ...block, blocks });
        break;
      }
      case "table": {
        const header = block.header.map((cell) =>
          sliceInlinesForReveal(cell, budget)
        );
        const rows: Inline[][][] = [];
        for (const row of block.rows) {
          if (budget.remaining <= 0) break;
          rows.push(row.map((cell) => sliceInlinesForReveal(cell, budget)));
        }
        result.push({ ...block, header, rows });
        break;
      }
      case "rule":
        result.push(block);
        budget.remaining--;
    }
  }
  return result;
}

export function sliceBlocksForReveal(
  blocks: readonly Block[],
  maxChars: number,
): Block[] {
  return sliceBlockTree(blocks, {
    remaining: Math.max(0, Math.floor(maxChars)),
  });
}

export interface PendingReveal {
  allBlocks: readonly Block[];
  pending?: PendingMarkdown;
}

/** Literal fallback is only for missing ASTs, never empty parsed code or whitespace. */
export function pendingRevealLength(input: PendingReveal): number {
  if (!input.pending) return 0;
  const tail = input.allBlocks.slice(input.pending.from);
  return tail.length
    ? countBlocksText(tail)
    : input.pending.text.trim()
    ? input.pending.text.length
    : 0;
}

/** Subtract only the AST prefix that moved into settled slots, including snap lookahead. */
export function reconcilePendingAdvance(
  previous: PendingReveal | undefined,
  next: PendingReveal,
  prevRevealedChars: number,
): number {
  if (!next.pending) return 0;
  const nextCount = pendingRevealLength(next);
  if (!previous?.pending) return 0;
  if (
    next.pending.from < previous.pending.from ||
    next.pending.from === previous.pending.from &&
      !next.pending.text.startsWith(previous.pending.text)
  ) return nextCount;
  const oldTail = previous.allBlocks.slice(previous.pending.from);
  const visible = oldTail.length
    ? countBlocksText(sliceBlocksForReveal(oldTail, prevRevealedChars))
    : prevRevealedChars;
  const settledChars = countBlocksText(
    next.allBlocks.slice(previous.pending.from, next.pending.from),
  );
  return Math.min(nextCount, Math.max(0, visible - settledChars));
}

export function resolveLiveEdgeBlocks(input: {
  allBlocks: readonly Block[];
  pending?: PendingMarkdown;
  revealedChars: number;
  streaming: boolean;
}) {
  if (!input.pending) {
    return { settled: input.allBlocks, liveEdge: [], hasLiveEdge: false };
  }
  const settled = input.allBlocks.slice(0, input.pending.from);
  const tail = input.allBlocks.slice(input.pending.from);
  const liveEdge = tail.length === 0 && input.pending.text.trim()
    ? promptTextBlocks(
      slicePendingForReveal(
        input.pending.text,
        !input.streaming ? input.pending.text.length : input.revealedChars,
      ),
    )
    : !input.streaming || input.revealedChars >= countBlocksText(tail)
    ? tail
    : sliceBlocksForReveal(tail, input.revealedChars);
  return { settled, liveEdge, hasLiveEdge: liveEdge.length > 0 };
}

/** The clock and renderer must agree on the actual snapped visible prefix. */
export function snapLiveRevealBoundary(
  input: PendingReveal,
  chars: number,
): number {
  return countBlocksText(
    resolveLiveEdgeBlocks({
      ...input,
      revealedChars: chars,
      streaming: true,
    }).liveEdge,
  );
}

export function prefersReducedMotion(
  match = globalThis.matchMedia?.bind(globalThis),
): boolean {
  return match?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

export function createLiveRevealController(options: {
  publish(chars: number, animate: boolean): void;
  request(callback: FrameRequestCallback): number;
  cancel(handle: number): void;
  now(): number;
  reducedMotion(): boolean;
  snap?(chars: number): number;
}) {
  let initialized = false, streaming = false;
  let target = 0, revealed = 0;
  let frame: number | undefined;
  let state: RevealRateState;

  function clear() {
    if (frame !== undefined) options.cancel(frame);
    frame = undefined;
  }
  function land(chars: number, now: number) {
    clear();
    revealed = chars;
    state = {
      revealedLength: chars,
      lastTargetLength: chars,
      lastArrivalMs: now,
      lastFrameMs: now,
      smoothedCharsPerMs: 0,
    };
    options.publish(chars, false);
  }
  function tick(now: number) {
    frame = undefined;
    const reduced = options.reducedMotion();
    const step = computeRevealStep(state, target, now, {
      streaming,
      reducedMotion: reduced,
    });
    revealed = Math.min(
      target,
      Math.max(
        step.nextLength,
        options.snap?.(step.nextLength) ?? step.nextLength,
      ),
    );
    state = { ...step.nextState, revealedLength: revealed };
    options.publish(revealed, streaming && !reduced);
    if (revealed < target) frame = options.request(tick);
  }
  function update(chars: number, active: boolean, baseline?: number) {
    const now = options.now();
    const wasStreaming = streaming;
    streaming = active;
    const append = chars >= target;
    target = chars;
    if (
      !initialized || options.reducedMotion() ||
      (!active && !wasStreaming) || (baseline === undefined && !append)
    ) {
      initialized = true;
      land(chars, now);
      return;
    }
    if (baseline !== undefined) {
      revealed = baseline;
      state = {
        ...state,
        revealedLength: baseline,
        lastTargetLength: baseline,
        draining: undefined,
      };
      options.publish(baseline, false);
    }
    if (!active && wasStreaming) {
      state = {
        ...state,
        lastFrameMs: now,
        draining: { since: now, length: revealed },
      };
    }
    if (revealed === target) {
      clear();
      if (!active) options.publish(revealed, false);
      return;
    }
    frame ??= options.request(tick);
  }
  return { update, clear };
}
