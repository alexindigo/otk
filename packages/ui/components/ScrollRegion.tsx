// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./ScrollRegion.css" with { type: "text" };
import { type ComponentProps, dynamic } from "@solidjs/web";
import {
  createEffect,
  createSignal,
  createUniqueId,
  type Element,
  onSettled,
  untrack,
} from "solid-js";
import { nativeAttributes } from "./native-attributes.ts";
import { acquireViewport, type ViewportPosition } from "./viewport.ts";
import {
  revealScrollItem,
  scrollbarGeometry,
  scrollbarPosition,
} from "./scrollbar.ts";

export type ScrollAxis = "both" | "x" | "y";
export type ScrollbarPaint = "otk" | "native" | "thin" | "hidden";
/** Committed geometry borrowed by layout consumers, never measured again by them. */
export interface ScrollRegionGeometry {
  top: number;
  height: number;
  content: number;
  left: number;
  width: number;
  wide: number;
}
export interface ScrollRegionControl {
  scrollTo(left: number, top: number): void;
}

interface ScrollReveal {
  selector: string;
  key: string;
}
interface HorizontalPaging {
  item: string;
  reveal: ScrollReveal;
  previous(visible: () => boolean, page: () => void): Element;
  next(visible: () => boolean, page: () => void): Element;
}

/** Native elements borrow the same scroll policy without adding a wrapper. */
export function scrollRegion(
  axis: ScrollAxis = "both",
  scrollbar: ScrollbarPaint = "otk",
): string {
  return `otk-scroll${axis === "both" ? "" : ` otk-scroll-${axis}`}${
    scrollbar === "hidden" ? " otk-scrollbar-hidden" : " otk-scrollbar-otk"
  }`;
}

/** Scroll ownership, independent of content, geometry and position owners. */
export default function ScrollRegion<
  T extends "div" | "section" | "pre" | "textarea" | "ul" = "div",
>(
  props: Omit<ComponentProps<T>, "class"> & {
    as?: T;
    class?: ComponentProps<"div">["class"];
    frameClass?: string;
    /** Borrowed windows are flow content, not a second scroll boundary. */
    borrowed?: boolean;
    /** Keep the content mounted while a consumer toggles its scroll boundary. */
    inactive?: boolean;
    axis?: ScrollAxis;
    scrollbar?: ScrollbarPaint;
    /** For horizontal-only lanes: reveal the track in its own row on overflow. */
    horizontalTrack?: "in-flow";
    paging?: HorizontalPaging;
    reveal?: ScrollReveal;
    onGeometry?(geometry: ScrollRegionGeometry): void;
    control?(control: ScrollRegionControl): void;
  },
): Element {
  // The dynamic tag preserves T at the public boundary. Native event/ref types
  // are consumed by this binding, not passed to a union of intrinsic tags.
  const native = nativeAttributes<Record<string, unknown>>(
    () => props.paging ? { ...props, onWheel: pageWheel } : props,
    [
      "children",
      "class",
      "axis",
      "scrollbar",
      "as",
      "frameClass",
      "borrowed",
      "inactive",
      "horizontalTrack",
      "paging",
      "reveal",
      "onGeometry",
      "control",
    ],
  );
  const Tag = dynamic(() => props.as ?? "div");
  const field = untrack(() => props.as === "textarea");
  const Frame = dynamic(() => field ? "span" : "div");
  const id = createUniqueId();
  let viewport!: HTMLElement, owner: ViewportPosition | undefined;
  const [metrics, setMetrics] = createSignal({
    top: 0,
    height: 0,
    content: 0,
    left: 0,
    width: 0,
    wide: 0,
  });
  const [active, setActive] = createSignal(false);
  const [dragging, setDragging] = createSignal(false);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const wake = () => {
    setActive(true);
    clearTimeout(idle);
    idle = setTimeout(() => setActive(false), 1200);
  };
  const revealTarget = () => props.reveal ?? props.paging?.reveal;
  function geometry(horizontal: boolean) {
    return horizontal
      ? { viewport: viewport.clientWidth, content: viewport.scrollWidth }
      : { viewport: viewport.clientHeight, content: viewport.scrollHeight };
  }
  const reveal = () => {
    const target = revealTarget();
    if (target) revealScrollItem(viewport, target.selector);
  };
  createEffect(() => revealTarget()?.key, () => onSettled(reveal));
  const apply = (direction: -1 | 1) => {
    if (!props.paging) return;
    const bounds = viewport.getBoundingClientRect();
    const items = Array.from(viewport.querySelectorAll(props.paging.item));
    const visible = items.filter((item) => {
      const box = item.getBoundingClientRect();
      return box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
    });
    const boundary = direction > 0 ? visible.at(-1) : visible[0];
    // Overlap pages when possible; a page containing one item moves to its
    // neighbour instead so it can make progress in either direction.
    const target = boundary && visible.length === 1
      ? items[items.indexOf(boundary) + direction]
      : boundary;
    const box = target?.getBoundingClientRect();
    viewport.scrollBy({
      left: box
        ? direction > 0 ? box.left - bounds.left : box.right - bounds.right
        : direction * viewport.clientWidth,
    });
  };
  onSettled(() => {
    if (props.borrowed) return;
    const lease = acquireViewport(viewport);
    owner = lease.owner;
    props.control?.({
      scrollTo(left, top) {
        viewport.scrollTo({ left });
        owner?.input(top);
      },
    });
    let width: number | undefined;
    const update = (horizontal = false) => {
      if (horizontal) {
        const next = { ...metrics(), left: viewport.scrollLeft };
        setMetrics(next);
        props.onGeometry?.(next);
        return;
      }
      const committed = owner!.snapshot();
      // Revision zero precedes the first measurement transaction. Do not paint
      // a provisional virtual estimate while descendant leases are still held.
      if (!committed.revision) return;
      if (props.paging && width !== viewport.clientWidth) {
        width = viewport.clientWidth;
        reveal();
      }
      const next = {
        top: committed.scrollTop,
        height: committed.viewportHeight,
        content: committed.contentHeight,
        left: viewport.scrollLeft,
        width: viewport.clientWidth,
        wide: viewport.scrollWidth,
      };
      setMetrics(next);
      props.onGeometry?.(next);
    };
    const release = owner.subscribeSnapshot(() => update());
    // Nonvirtual flow has no measurement transaction; the same position owner
    // commits its changing extents. Virtual descendants retain their barriers.
    const flow = owner.observe(viewport);
    const scroll = () => {
      update(true);
      wake();
    };
    viewport.addEventListener("scroll", scroll, { passive: true });
    update();
    return () => {
      clearTimeout(idle);
      release();
      flow();
      lease.release();
      viewport.removeEventListener("scroll", scroll);
      owner = undefined;
    };
  });
  function Bar(input: { axis: "x" | "y" }) {
    let track!: HTMLDivElement;
    const [length, setLength] = createSignal(0);
    const horizontal = input.axis === "x";
    const values = () =>
      horizontal
        ? {
          view: metrics().width,
          content: metrics().wide,
          position: metrics().left,
        }
        : {
          view: metrics().height,
          content: metrics().content,
          position: metrics().top,
        };
    const thumbGeometry = () => {
      const m = values();
      return scrollbarGeometry(m.view, m.content, m.position, length());
    };
    const coordinate = (event: PointerEvent) =>
      horizontal ? event.clientX : event.clientY;
    let drag: { id: number; start: number; offset: number } | undefined;
    const apply = (offset: number) => {
      const m = values(),
        position = scrollbarPosition(offset, m.view, m.content, length());
      if (horizontal) viewport.scrollLeft = position;
      else owner?.input(position);
      wake();
    };
    const end = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      drag = undefined;
      setDragging(false);
      if (track.hasPointerCapture(event.pointerId)) {
        track.releasePointerCapture(event.pointerId);
      }
      wake();
    };
    onSettled(() => {
      const resize = new ResizeObserver(() =>
        setLength(horizontal ? track.clientWidth : track.clientHeight)
      );
      resize.observe(track);
      setLength(horizontal ? track.clientWidth : track.clientHeight);
      return () => resize.disconnect();
    });
    return (
      <div
        ref={track}
        class={["otk-scroll-track", `otk-scroll-track-${input.axis}`]}
        role="scrollbar"
        {...tooltip(
          `${
            horizontal ? "Horizontal" : "Vertical"
          } scroll - click the track or drag the thumb to move through the content.`,
        )}
        aria-controls={props.id ?? id}
        aria-label={horizontal ? "Horizontal scroll" : "Vertical scroll"}
        aria-orientation={horizontal ? "horizontal" : "vertical"}
        aria-valuemin={0}
        aria-valuemax={thumbGeometry().maximum}
        aria-valuenow={values().position}
        hidden={props.inactive || props.scrollbar === "hidden" ||
          !thumbGeometry().maximum ||
          (props.axis === "x" && !horizontal) ||
          (props.axis === "y" && horizontal)}
        onPointerDown={(event: PointerEvent) => {
          if (event.button !== 0) return;
          event.preventDefault();
          const rect = track.getBoundingClientRect();
          const point = coordinate(event) - (horizontal ? rect.left : rect.top);
          const thumb = thumbGeometry();
          if (point < thumb.offset || point > thumb.offset + thumb.size) {
            apply(point - thumb.size / 2);
          }
          drag = {
            id: event.pointerId,
            start: coordinate(event),
            offset: thumbGeometry().offset,
          };
          track.setPointerCapture(event.pointerId);
          setDragging(true);
          wake();
        }}
        onPointerMove={(event: PointerEvent) => {
          if (
            drag?.id === event.pointerId && coordinate(event) !== drag.start
          ) {
            apply(
              drag.offset + coordinate(event) - drag.start,
            );
          }
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onWheel={(event: WheelEvent) => {
          const delta = horizontal
            ? event.deltaX || event.deltaY
            : event.deltaY;
          const sizes = geometry(horizontal);
          if (
            event.defaultPrevented || event.ctrlKey || event.metaKey ||
            !delta || sizes.content <= sizes.viewport
          ) return;
          const m = values();
          event.preventDefault();
          const unit = event.deltaMode === 2
            ? sizes.viewport
            : event.deltaMode === 1
            ? parseFloat(getComputedStyle(viewport).lineHeight) || 1
            : 1;
          const next = m.position + delta * unit;
          if (horizontal) viewport.scrollLeft = next;
          else owner?.input(next);
          wake();
        }}
      >
        <div
          class="otk-scroll-thumb"
          style={horizontal
            ? {
              width: `${thumbGeometry().size}px`,
              transform: `translateX(${thumbGeometry().offset}px)`,
            }
            : {
              height: `${thumbGeometry().size}px`,
              transform: `translateY(${thumbGeometry().offset}px)`,
            }}
        />
      </div>
    );
  }
  function pageWheel(event: WheelEvent) {
    if (
      !props.paging || event.defaultPrevented || event.ctrlKey ||
      event.metaKey ||
      Math.abs(event.deltaY) <= Math.abs(event.deltaX)
    ) return;
    const sizes = geometry(true);
    if (sizes.content <= sizes.viewport) return;
    event.preventDefault();
    const unit = event.deltaMode === 1
      ? 16
      : event.deltaMode === 2
      ? sizes.viewport
      : 1;
    viewport.scrollBy({ left: event.deltaY * unit });
  }
  const content = () => (
    <Tag
      {...native.attributes}
      id={props.id ?? id}
      ref={[
        props.ref as ComponentProps<"div">["ref"],
        native.ref,
        (element: HTMLElement) => viewport = element,
      ]}
      class={[
        !props.borrowed && !props.inactive &&
        scrollRegion(props.axis, props.scrollbar),
        props.class,
      ]}
    >
      {props.children}
    </Tag>
  );
  if (untrack(() => props.borrowed)) return content();
  return (
    <>
      {props.paging?.previous(() => metrics().left > 1, () => apply(-1))}
      <Frame
        class={["otk-scroll-frame", props.frameClass, {
          "otk-scroll-field": field,
          "has-in-flow-track": props.axis === "x" &&
            props.horizontalTrack === "in-flow",
          "is-scrolling": active(),
          "is-dragging": dragging(),
        }]}
        hidden={props.hidden}
      >
        {content()}
        <Bar axis="y" />
        <Bar axis="x" />
      </Frame>
      {props.paging?.next(
        () => metrics().left + metrics().width < metrics().wide - 1,
        () => apply(1),
      )}
    </>
  );
}
