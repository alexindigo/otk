// SPDX-License-Identifier: LGPL-3.0-only
import "./Code.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  For,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { highlightBlock, highlightCaptureWindow } from "../highlight/client.ts";
import { useHighlightLease } from "../highlight/context.tsx";
import { CodeProjection, type SourceGroup } from "../highlight/lines.ts";
import {
  observeRawSource,
  observeSourceSelection,
  sourceSelected,
} from "../highlight/source-demand.ts";
import type { HighlightToken } from "../highlight/types.ts";
import CodeGroup from "./CodeGroup.tsx";
interface SourcePiece {
  key: number;
  start: number;
  end: number;
  group?: SourceGroup;
}
function RawSource(props: {
  text: string;
  source: string;
  start: number;
  terminal: boolean;
  mount(selected: () => boolean): () => void;
  onDemand(range?: { start: number; end: number }): void;
  onSelection(): void;
}) {
  let element!: HTMLSpanElement;
  let previous = "", fragments: readonly { text: string }[] = [];
  const parts = createMemo(() => {
    const text = props.text;
    if (!text.startsWith(previous) || !fragments.length) {
      fragments = Object.freeze([Object.freeze({ text })]);
    } else if (text.length > previous.length) {
      fragments = Object.freeze([
        ...fragments,
        Object.freeze({ text: text.slice(previous.length) }),
      ]);
    }
    previous = text;
    return fragments;
  });
  onSettled(() => {
    const selected = () => sourceSelected(element);
    const release = props.mount(selected);
    let pinned = selected();
    const select = () => {
      const next = selected();
      if (next === pinned) return;
      pinned = next;
      props.onSelection();
    };
    const releaseDemand = observeRawSource(
      element,
      () => ({ text: props.source, start: props.start }),
      (range) => props.onDemand(range),
    );
    const releaseSelection = observeSourceSelection(select);
    return () => {
      releaseDemand();
      releaseSelection();
      release();
    };
  });
  return (
    <>
      <span
        class="otk-code-plain"
        ref={(el) => {
          element = el;
        }}
      >
        <For each={parts()} keyed={(fragment) => fragment}>
          {(fragment) => <>{untrack(fragment).text}</>}
        </For>
      </span>
      <Show when={props.terminal && /[\r\n]$/.test(props.text)}>
        <span class="otk-code-line" />
      </Show>
    </>
  );
}
export default function Code(
  props: {
    text: string;
    lang?: string;
    streaming?: boolean;
    lineNumbers?: boolean;
    startLine?: number;
    mark?: { start: number; end?: number };
    /** Reveal source fence markers without an ancestor styling this renderer. */
    revealFence?: boolean;
  },
): import("solid-js").Element {
  const block = highlightBlock(
    untrack(() => (props.lang || "text").toLowerCase()),
    untrack(() => props.text),
    useHighlightLease(),
  );
  const [rawTick, setRawTick] = createSignal(0);
  const [selectionTick, setSelectionTick] = createSignal(0);
  const [styles, setStyles] = createStore<
    Record<number, { owner: number; tokens: HighlightToken[][] } | undefined>
  >({});
  let currentInput:
    | Readonly<{ text: string; lang: string; streaming: boolean }>
    | undefined;
  const input = createMemo(() => {
    const text = props.text,
      lang = (props.lang || "text").toLowerCase(),
      streaming = props.streaming ?? false;
    // Content/header replacements do not change the code producer's identity.
    // Both layout and capture borrow the same normalized source snapshot.
    if (
      currentInput?.text === text && currentInput.lang === lang &&
      currentInput.streaming === streaming
    ) return currentInput;
    return currentInput = Object.freeze({ text, lang, streaming });
  });
  const tails = new Map<number, () => boolean>();
  const tailFocus = new Map<
    number,
    { owner: number; start: number; end: number }
  >();
  let requested: { owner: number; start: number } | undefined;
  let model = new CodeProjection("", "text");
  let displayedGroups: readonly SourceGroup[] = [];
  let displayedSource = "";
  const tailSelected = () => [...tails.values()].some((selected) => selected());
  // This computation participates in the same render frame as new sibling
  // blocks. It performs one bounded source operation; no post-commit setter can
  // leave an appended suffix missing while the sibling paragraph is visible.
  const frame = createMemo(() => {
    const value = input();
    rawTick();
    selectionTick();
    const compatible = value.text.startsWith(displayedSource);
    if (value.lang !== model.lang || !model.append(value.text)) {
      model = new CodeProjection(value.text, value.lang, model);
    }
    if (!compatible) displayedGroups = [];
    const pinned = compatible && tailSelected();
    let group: SourceGroup | undefined;
    if (requested?.owner === model.id && !pinned) {
      group = model.reserve(requested.start);
      requested = undefined;
    } else if (!model.complete) {
      const built = model.build();
      if (!displayedGroups.length) group = built?.group;
    }
    const next = displayedGroups.map((shown) =>
      model.groups.find((candidate) => candidate.key === shown.key) ?? shown
    );
    if (!pinned) {
      if (group) {
        const index = next.findIndex((shown) => shown.key === group!.key);
        if (index < 0) next.push(group);
        else next[index] = group;
      }
    }
    displayedGroups = Object.freeze(next.sort((a, b) => a.start - b.start));
    displayedSource = value.text;
    return Object.freeze({
      model,
      source: value.text,
      complete: model.complete,
      groups: displayedGroups,
    });
  });
  let disposed = false, scheduled = false;
  let generation = 0;
  const warm = new Set<number>();
  const projections = new Map<
    number,
    { owner: number; tokens: HighlightToken[] }
  >();
  const updateFocus = () => {
    if (disposed) return;
    const current = frame(), owner = current.model;
    const ranges = current.groups.filter((group) => warm.has(group.key)).map((
      group,
    ) => ({
      start: group.start,
      end: group.end,
    }));
    for (const focus of tailFocus.values()) {
      if (
        focus.owner === owner.id &&
        !ranges.some((range) => range.start === focus.start)
      ) {
        ranges.push({ start: focus.start, end: focus.end });
      }
    }
    ranges.sort((a, b) => a.start - b.start);
    block.focus(ranges);
  };
  const mountTail = (key: number, selected: () => boolean) => {
    tails.set(key, selected);
    return () => {
      tails.delete(key);
      tailFocus.delete(key);
      updateFocus();
    };
  };
  const demandTail = (key: number, range?: { start: number; end: number }) => {
    if (disposed) return;
    if (range) {
      const current = frame(), owner = current.model.id;
      tailFocus.set(key, { owner, ...range });
      if (!current.groups.some((group) => group.start === range.start)) {
        requested = { owner, start: range.start };
        enqueue();
      }
    } else tailFocus.delete(key);
    updateFocus();
  };
  const channel = new MessageChannel();
  const enqueue = () => {
    if (!disposed && !scheduled) {
      scheduled = true;
      channel.port2.postMessage(null);
    }
  };
  channel.port1.onmessage = () => {
    scheduled = false;
    if (disposed) return;
    const current = frame(), owner = current.model;
    for (const [start, projection] of projections) {
      if (projection.owner !== owner.id) {
        projections.delete(start);
        continue;
      }
      const group = current.groups.find((group) => group.start === start);
      if (!group || !warm.has(group.key)) continue;
      projections.delete(start);
      const tokens = owner.projectSource(group, start, projection.tokens);
      if (!tokens) continue;
      setStyles((draft) => {
        draft[group.key] = { owner: owner.id, tokens };
      });
      enqueue();
      return;
    }
    // Styles are a group projection, not a prerequisite for source layout.
    for (const group of current.groups) {
      const index = owner.groups.findIndex((candidate) =>
        candidate.key === group.key
      );
      if (
        !warm.has(group.key) ||
        (index >= 0
          ? !owner.dirty.has(index)
          : styles[group.key]?.owner === owner.id)
      ) continue;
      if (index >= 0) owner.dirty.delete(index);
      const tokens = owner.project(group);
      if (tokens) {
        setStyles((draft) => {
          draft[group.key] = { owner: owner.id, tokens };
        });
        enqueue();
        return;
      }
    }
    if (!owner.complete || (requested?.owner === owner.id && !tailSelected())) {
      setRawTick((value) => value + 1);
      enqueue();
    }
  };
  const capture = highlightCaptureWindow(({
    value,
    owner,
  }: { value: ReturnType<typeof input>; owner: CodeProjection }) => {
    if (disposed) return;
    const id = ++generation;
    updateFocus();
    void block.capture({
      generation: id,
      lang: value.lang,
      text: value.text,
      streaming: value.streaming,
    }, (chunk) => {
      if (
        disposed || frame().model !== owner ||
        !owner.source.startsWith(value.text)
      ) return;
      // Worker and cached progress are bounded; there is no per-prefix ack.
      for (
        const _ of owner.accept(
          value.lang,
          value.text,
          chunk.from,
          chunk.tokens,
        )
      ) { /* one bounded result */ }
      enqueue();
    }, (chunk) => {
      if (
        disposed || frame().model !== owner ||
        !owner.source.startsWith(value.text)
      ) return;
      owner.verifySource(chunk.start, chunk.tokens);
      projections.set(chunk.start, { owner: owner.id, tokens: chunk.tokens });
      enqueue();
    }).catch(() => {/* The shared enhancement owner retains diagnostics. */});
  });
  createEffect(
    () => ({ value: input(), owner: frame().model }),
    ({ value, owner }, previous) => {
      if (previous?.value === value && previous.owner === owner) return;
      if (previous && previous.owner !== owner) block.cancel();
      if (!previous || previous.value.lang !== value.lang) {
        void block.prepare(value.lang, value.text).catch(() => {
          /* Preparation is optional; source layout never depends on it. */
        });
      }
      enqueue();
      capture.submit({ value, owner });
    },
  );
  const demand = (key: number, visible: boolean) => {
    if (disposed) return;
    if (visible) {
      warm.add(key);
      const owner = frame().model,
        index = owner.groups.findIndex((group) => group.key === key);
      if (index >= 0) owner.dirty.add(index);
      enqueue();
    } else {
      warm.delete(key);
      setStyles((draft) => {
        delete draft[key];
      });
    }
    updateFocus();
  };
  onSettled(() => {
    return () => {
      disposed = true;
      capture.stop();
      channel.port1.close();
      channel.port2.close();
      block.dispose();
      warm.clear();
      projections.clear();
      tails.clear();
      tailFocus.clear();
      requested = undefined;
    };
  });
  const pieces = createMemo(() => {
    const current = frame();
    const result: SourcePiece[] = [];
    let start = 0;
    for (const group of current.groups) {
      if (group.start > start) {
        result.push({ key: -start - 1, start, end: group.start });
      }
      result.push({
        key: group.key,
        start: group.start,
        end: group.end,
        group,
      });
      start = group.end;
    }
    if (
      start < current.source.length ||
      (!current.complete && current.groups.at(-1)?.rows.at(-1)?.newline)
    ) result.push({ key: -start - 1, start, end: current.source.length });
    return result;
  });
  const numbers = createMemo(() =>
    props.text.split(/\r\n|\n|\r/).map((_, i) => i + (props.startLine ?? 1))
  );
  const renderNumbers = () => {
    const rows = numbers(), mark = props.mark;
    if (!mark || !rows.includes(mark.start)) return rows.join("\n");
    const first = mark.start - rows[0];
    const last = Math.min(rows.length, (mark.end ?? mark.start) - rows[0] + 1);
    return (
      <>
        {first ? `${rows.slice(0, first).join("\n")}\n` : ""}
        <For each={rows.slice(first, last)}>
          {(line) => (
            <>
              <span
                class="otk-code-number is-marked"
                ref={(element) => {
                  if (line === mark.start) {
                    requestAnimationFrame(() => {
                      if (element.isConnected) {
                        element.scrollIntoView({
                          block: "nearest",
                          inline: "nearest",
                        });
                      }
                    });
                  }
                }}
              >
                {line}
              </span>
              {line < rows.at(-1)! ? "\n" : ""}
            </>
          )}
        </For>
        {rows.slice(last).join("\n")}
      </>
    );
  };
  return (
    <div
      class="otk-code"
      data-language={props.lang || "text"}
      data-numbered={props.lineNumbers ? "true" : "false"}
      data-reveal-fence={props.revealFence ? "true" : undefined}
    >
      <Show when={props.text.length || props.lineNumbers || props.revealFence}>
        <Show when={props.lineNumbers}>
          <ScrollRegion
            as="pre"
            axis="x"
            class="otk-code-numbers"
            aria-hidden="true"
          >
            {renderNumbers()}
          </ScrollRegion>
        </Show>
        <ScrollRegion as="pre" axis="x" class="otk-code-content">
          <code>
            <For each={pieces()} keyed={(piece) => piece.key}>
              {(piece) => (
                <Show
                  when={piece().group}
                  fallback={
                    <RawSource
                      text={frame().source.slice(piece().start, piece().end)}
                      source={frame().source}
                      start={piece().start}
                      terminal={piece().end === frame().source.length}
                      mount={(selected) => mountTail(piece().key, selected)}
                      onDemand={(range) => demandTail(piece().key, range)}
                      onSelection={() => {
                        setSelectionTick((value) => value + 1);
                        enqueue();
                      }}
                    />
                  }
                >
                  {(group) => (
                    <CodeGroup
                      rows={group().rows}
                      tokens={styles[group().key]?.owner === frame().model.id
                        ? styles[group().key]?.tokens
                        : undefined}
                      onDemand={(visible) => demand(group().key, visible)}
                    />
                  )}
                </Show>
              )}
            </For>
          </code>
        </ScrollRegion>
      </Show>
    </div>
  );
}
