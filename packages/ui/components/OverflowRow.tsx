// SPDX-License-Identifier: LGPL-3.0-only
import {
  fitOverflow,
  groupOverflowItems,
  itemExceedsOverflowRow,
} from "@otk/client";
import {
  createMemo,
  createSignal,
  type Element,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import "./OverflowRow.css" with { type: "text" };
import ContentSlot from "./ContentSlot.tsx";
import ScrollRegion from "./ScrollRegion.tsx";

/** Owns only its item frames. Measurement content has no controls or registrations. */
export default function OverflowRow<T extends { key: string }>(props: {
  items: readonly T[];
  required: readonly string[];
  preferred?: readonly string[];
  class?: string;
  /** Borrow the parent's two tracks, splitting the ordered items after this
   * key. More belongs in the trailing track. */
  splitAfter?: string;
  afterLeading?: () => Element;
  /** Use the sizing face for an item whose live content owns its own fit. */
  fitItem?: string;
  /** Size to the items' intrinsic extent, bounded by the available space. */
  intrinsic?: boolean;
  /** Keep inline action strips on one line. */
  singleLine?: boolean;
  /** Cap height at 40% of the viewport and scroll vertically past that. */
  scrollable?: boolean;
  /** Group consecutive items with the same key in one keyed wrapper. */
  group?(item: T): string | undefined;
  /** The layout consumer receives visible keys; its owner can link adjacent data. */
  presented?(visible: readonly string[]): readonly T[];
  /** Keep the current or edited item scrolled into view. */
  reveal?: string;
  /** Readable content floor; required items reflow instead of clipping it. */
  minimumItemSize?(item: T): string;
  measure(item: () => T): Element;
  children(item: () => T, compact: () => boolean): Element;
  more(keys: () => readonly string[]): Element;
}): Element {
  let root!: HTMLDivElement, sizing!: HTMLSpanElement;
  const frames = new Map<string, HTMLElement>();
  const liveFrames = new Map<string, HTMLElement>();
  const [measurements, setMeasurements] = createSignal({
    available: 0,
    widths: new Map<string, number>(),
    gap: 0,
    moreWidth: 0,
  });
  let observer: ResizeObserver | undefined;
  const [gesture, setGesture] = createSignal<ReturnType<typeof fitSnapshot>>();
  let releaseClick: ReturnType<typeof setTimeout> | undefined;
  const releaseGesture = () => {
    clearTimeout(releaseClick);
    setGesture(undefined);
  };
  const measure = () => {
    const widths = new Map(
      [...frames].map((
        [key, element],
      ) => [key, element.getBoundingClientRect().width]),
    );
    for (const key of props.required) {
      const current = liveFrames.get(key)?.getBoundingClientRect().width;
      // A required item may already have shrunk to make room for its optional
      // neighbours. Feeding that compressed width back into fitting lets those
      // neighbours permanently squeeze it to zero. Reserve its natural width
      // (or a larger live editor) before deciding which optional items fit.
      if (current) widths.set(key, Math.max(widths.get(key) ?? 0, current));
    }
    const css = getComputedStyle(root);
    const next = {
      available: root.getBoundingClientRect().width,
      widths,
      gap: parseFloat(css.columnGap) || 0,
      moreWidth: sizing.getBoundingClientRect().width,
    };
    setMeasurements((old) =>
      old.available === next.available &&
        old.gap === next.gap &&
        old.moreWidth === next.moreWidth && props.items.every((item) =>
          old.widths.get(item.key) === widths.get(item.key)
        )
        ? old
        : next
    );
  };
  onSettled(() => {
    observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(sizing);
    for (const frame of frames.values()) observer.observe(frame);
    for (const frame of liveFrames.values()) observer.observe(frame);
    let active = true;
    void document.fonts.ready.then(() => {
      if (active) measure();
    });
    measure();
    const outside = (event: PointerEvent) => {
      if (
        event.type === "pointercancel" || !root.contains(event.target as Node)
      ) {
        releaseGesture();
      }
    };
    document.addEventListener("pointerup", outside, true);
    document.addEventListener("pointercancel", outside, true);
    const clicked = () => {
      if (!gesture()) return;
      clearTimeout(releaseClick);
      // Capture sees clicks even when an action stops propagation. A microtask
      // here can refit before the native click reaches its target listener.
      releaseClick = setTimeout(releaseGesture, 0);
    };
    document.addEventListener("click", clicked, true);
    return () => {
      active = false;
      clearTimeout(releaseClick);
      observer?.disconnect();
      document.removeEventListener("pointerup", outside, true);
      document.removeEventListener("pointercancel", outside, true);
      document.removeEventListener("click", clicked, true);
    };
  });
  const fitSnapshot = () => {
    const items = props.items;
    const measured = measurements();
    const fit = fitOverflow({
      ...measured,
      keys: items.map((item) => item.key),
      required: props.required,
      preferred: props.preferred,
    });
    const reveal = props.reveal;
    if (reveal) {
      queueMicrotask(() =>
        liveFrames.get(reveal)?.scrollIntoView({
          inline: "nearest",
          block: "nearest",
        })
      );
    }
    const laneAvailable = fit.overflow.length
      ? Math.max(0, measured.available - measured.moreWidth - measured.gap)
      : measured.available;
    return {
      visible: items.filter((item) => fit.visible.includes(item.key)),
      overflow: fit.overflow,
      naturalWidths: measured.widths,
      laneAvailable,
    };
  };
  const fitted = createMemo(fitSnapshot);
  const snapshot = createMemo(() => gesture() ?? fitted());
  const presented = createMemo(() =>
    new Map(
      props.presented?.(snapshot().visible.map((item) => item.key))
        .map((item) => [item.key, item]),
    )
  );
  const grouped = createMemo(() =>
    props.group ? groupOverflowItems(props.items, props.group) : undefined
  );
  const splitPoint = () =>
    props.items.findIndex((item) => item.key === props.splitAfter) + 1;
  const renderItems = (inTrack: () => readonly T[]) => (
    <For
      each={inTrack()}
      keyed={(item) => item.key}
    >
      {(item) => {
        const key = item().key;
        let frame: HTMLElement;
        onCleanup(() => {
          if (frame) observer?.unobserve(frame);
          liveFrames.delete(key);
        });
        const visible = () =>
          snapshot().visible.some((value) => value.key === key);
        const fittedWidth = () =>
          props.fitItem === key ? snapshot().naturalWidths.get(key) : undefined;
        return (
          <div
            class="otk-overflow-item"
            data-overflow-key={key}
            data-fit-item={props.fitItem === key ? "true" : undefined}
            data-pinned={props.required.includes(key) ? "true" : undefined}
            style={{
              "min-inline-size": props.minimumItemSize?.(item()),
              "--overflow-item-width": fittedWidth() === undefined
                ? undefined
                : `${fittedWidth()}px`,
            }}
            hidden={!visible()}
            inert={!visible()}
            ref={(element) => {
              frame = element;
              liveFrames.set(key, element);
              observer?.observe(element);
            }}
          >
            <ContentSlot
              content={() =>
                props.children(
                  () => presented().get(key) ?? item(),
                  () =>
                    itemExceedsOverflowRow(
                      snapshot().naturalWidths.get(key),
                      snapshot().laneAvailable,
                    ),
                )}
            />
          </div>
        );
      }}
    </For>
  );
  const laneContent = () => (
    <Show
      when={grouped()}
      fallback={renderItems(() => props.items)}
    >
      {(groups) => (
        <For each={groups()} keyed={(group) => group.key}>
          {(group) => (
            <div
              class="otk-overflow-group"
              data-overflow-group={group().key}
            >
              {renderItems(() => group().items)}
            </div>
          )}
        </For>
      )}
    </Show>
  );
  const more = () => (
    <Show when={!!snapshot().overflow.length}>
      <div class="otk-overflow-more">
        <ContentSlot content={() => props.more(() => snapshot().overflow)} />
      </div>
    </Show>
  );
  return (
    <div
      class={["otk-overflow-row", props.class, {
        "has-overflow": snapshot().overflow.length > 0,
        "is-intrinsic": props.intrinsic === true,
        "is-single-line": props.singleLine === true,
        "is-scrollable": props.scrollable === true,
        "is-split": props.splitAfter !== undefined,
      }]}
      ref={(e) => root = e}
      onPointerDown={() => {
        clearTimeout(releaseClick);
        setGesture(fitted());
      }}
    >
      <div
        class="otk-overflow-measure"
        aria-hidden="true"
        inert
      >
        <For each={props.items} keyed={(item) => item.key}>
          {(item) => {
            const key = item().key;
            let element: HTMLElement;
            onCleanup(() => {
              if (element) observer?.unobserve(element);
              frames.delete(key);
            });
            return (
              <span
                data-overflow-key={key}
                ref={(frame) => {
                  element = frame;
                  frames.set(key, frame);
                  observer?.observe(frame);
                }}
              >
                <ContentSlot content={() => props.measure(item)} />
              </span>
            );
          }}
        </For>
        <span ref={(e) => sizing = e}>...</span>
      </div>
      <Show
        when={props.splitAfter !== undefined}
        fallback={
          <>
            <ScrollRegion
              axis="y"
              frameClass="otk-overflow-lane"
              class="otk-overflow-items"
              borrowed={!props.scrollable}
            >
              {laneContent()}
            </ScrollRegion>
            {more()}
          </>
        }
      >
        <div class="otk-overflow-items otk-overflow-leading-slot">
          {renderItems(() => props.items.slice(0, splitPoint()))}
          {props.afterLeading?.()}
        </div>
        <div class="otk-overflow-items otk-overflow-trailing-slot">
          {renderItems(() => props.items.slice(splitPoint()))}
          {more()}
        </div>
      </Show>
    </div>
  );
}
