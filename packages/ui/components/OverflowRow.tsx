// SPDX-License-Identifier: LGPL-3.0-only
import { compactOverflowTitle, fitOverflow } from "@otk/client";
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
  /** Compact navigation trails fold optional items; they never grow more rows. */
  singleLine?: boolean;
  /** Allow paging required items when even the compact row cannot fit. */
  scrollRequired?: boolean;
  /** The layout consumer receives visible keys; its owner can link adjacent data. */
  presented?(visible: readonly string[]): readonly T[];
  /** Prefer the full width of one item before expanding other compact items. */
  preserveTitle?: string;
  /** Ordered full -> compact-all -> aggregate fitting, never a partial trail. */
  compactMeasure?(item: () => T): Element;
  /** Preserve editors without replacing their live keyed control. */
  uncompacted?: readonly string[];
  /** Keep the current crumb reachable when whole first words exceed the lane. */
  reveal?: string;
  /** Readable content floor; required items reflow instead of clipping it. */
  minimumItemSize?(item: T): string;
  measure(item: () => T): Element;
  children(
    item: () => T,
    compact: () => boolean,
    scrolling: () => boolean,
  ): Element;
  more(keys: () => readonly string[]): Element;
}): Element {
  let root!: HTMLDivElement, sizing!: HTMLSpanElement;
  const frames = new Map<string, HTMLElement>();
  const compactFrames = new Map<string, HTMLElement>();
  const liveFrames = new Map<string, HTMLElement>();
  const [measurements, setMeasurements] = createSignal({
    available: 0,
    widths: new Map<string, number>(),
    compactWidths: undefined as Map<string, number> | undefined,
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
      // In a progressive row only editors can exceed their measured title.
      if (props.compactMeasure && !props.uncompacted?.includes(key)) continue;
      const current = liveFrames.get(key)?.getBoundingClientRect().width;
      // A required item may already have shrunk to make room for its optional
      // neighbours. Feeding that compressed width back into fitting lets those
      // neighbours permanently squeeze it to zero. Reserve its natural width
      // (or a larger live editor) before deciding which optional items fit.
      if (current) widths.set(key, Math.max(widths.get(key) ?? 0, current));
    }
    const css = getComputedStyle(root);
    const compactWidths = props.compactMeasure
      ? new Map(
        [...compactFrames].map((
          [key, element],
        ) => [key, element.getBoundingClientRect().width]),
      )
      : undefined;
    for (const key of props.uncompacted ?? []) {
      if (compactWidths) compactWidths.set(key, widths.get(key) ?? 0);
    }
    const next = {
      available: root.getBoundingClientRect().width,
      widths,
      compactWidths,
      gap: parseFloat(css.columnGap) || 0,
      moreWidth: sizing.getBoundingClientRect().width,
    };
    setMeasurements((old) =>
      old.available === next.available &&
        old.gap === next.gap &&
        old.moreWidth === next.moreWidth && props.items.every((item) =>
          old.widths.get(item.key) === widths.get(item.key) &&
          old.compactWidths?.get(item.key) === next.compactWidths?.get(item.key)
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
    for (const frame of compactFrames.values()) observer.observe(frame);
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
    const items = props.items,
      fit = fitOverflow({
        ...measurements(),
        keys: items.map((item) => item.key),
        required: props.required,
        preferred: props.preferred,
        scrollRequired: props.scrollRequired ?? props.singleLine,
        preserveTitle: props.preserveTitle,
      });
    const reveal = props.reveal;
    if (reveal) {
      queueMicrotask(() =>
        liveFrames.get(reveal)?.scrollIntoView({
          inline: fit.mode === "scroll" ? "end" : "nearest",
          block: "nearest",
        })
      );
    }
    return {
      visible: items.filter((item) => fit.visible.includes(item.key)),
      overflow: fit.overflow,
      mode: fit.mode,
      widths: fit.widths,
      naturalWidths: measurements().widths,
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
  const splitPoint = () =>
    props.items.findIndex((item) => item.key === props.splitAfter) + 1;
  const items = (inTrack: () => readonly T[]) => (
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
          props.fitItem === key && snapshot().mode === "full"
            ? snapshot().naturalWidths.get(key)
            : snapshot().widths?.get(key);
        return (
          <div
            class="otk-overflow-item"
            data-overflow-key={key}
            data-fit-item={props.fitItem === key ? "true" : undefined}
            data-pinned={props.required.includes(key) ? "true" : undefined}
            style={{
              "min-inline-size": props.compactMeasure
                ? undefined
                : props.minimumItemSize?.(item()),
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
                    compactOverflowTitle(
                      snapshot().mode,
                      key,
                      props.preserveTitle,
                      props.presented !== undefined,
                    ),
                  () => snapshot().mode === "scroll",
                )}
            />
          </div>
        );
      }}
    </For>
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
        "is-split": props.splitAfter !== undefined,
        "is-compact": snapshot().mode === "compact" ||
          snapshot().mode === "collapsed",
        "is-progressive": !!props.compactMeasure,
        "is-paged": snapshot().mode === "scroll",
      }]}
      data-fit-mode={snapshot().mode}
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
      <Show when={props.compactMeasure}>
        <div class="otk-overflow-compact-measure" aria-hidden="true" inert>
          <For each={props.items} keyed={(item) => item.key}>
            {(item) => {
              const key = item().key;
              let element: HTMLElement;
              onCleanup(() => {
                if (element) observer?.unobserve(element);
                compactFrames.delete(key);
              });
              return (
                <span
                  data-overflow-key={key}
                  ref={(frame) => {
                    element = frame;
                    compactFrames.set(key, frame);
                    observer?.observe(frame);
                  }}
                >
                  <ContentSlot content={() => props.compactMeasure!(item)} />
                </span>
              );
            }}
          </For>
        </div>
      </Show>
      <Show
        when={props.splitAfter !== undefined}
        fallback={
          <>
            <ScrollRegion
              axis="x"
              frameClass="otk-overflow-lane"
              class="otk-overflow-items"
              borrowed={!props.compactMeasure ||
                !(props.scrollRequired ?? props.singleLine)}
            >
              {items(() => props.items)}
            </ScrollRegion>
            {more()}
          </>
        }
      >
        <div class="otk-overflow-items otk-overflow-leading-slot">
          {items(() => props.items.slice(0, splitPoint()))}
          {props.afterLeading?.()}
        </div>
        <div class="otk-overflow-items otk-overflow-trailing-slot">
          {items(() => props.items.slice(splitPoint()))}
          {more()}
        </div>
      </Show>
    </div>
  );
}
