// SPDX-License-Identifier: LGPL-3.0-only

export interface MetaRowChildSnapshot {
  width: number;
  hidden: boolean;
  compact: boolean;
  ownLine: boolean;
}

export interface MetaRowSettledSnapshot {
  available: number;
  gap: number;
  children: readonly MetaRowChildSnapshot[];
  fixedWidths?: readonly number[];
}

export interface RegisteredMetaFrame {
  element: HTMLElement;
  /** Unranked facts retain their original visual-index-plus-one priority. */
  rank(): number | undefined;
  required(): boolean;
  canCompact(): boolean;
}

export interface MetaRowRegistry {
  register(frame: RegisteredMetaFrame): () => void;
  notify(): void;
}

/** Match the compact face's Show eligibility, including falsy render values. */
export function metaItemCanCompact(
  compactInPlace: boolean | undefined,
  compact: unknown,
): boolean {
  return !!compactInPlace || Boolean(compact);
}

/** Direct HTML layout participants, without taking ownership of their state. */
export function metaRowElements(root: HTMLElement): HTMLElement[] {
  const elementType = root.ownerDocument.defaultView?.HTMLElement;
  return Array.from(root.children).filter((element): element is HTMLElement =>
    !!elementType && element instanceof elementType
  );
}

/** Unregistered siblings reserve read-only width but can never yield for us. */
export function unownedMetaWidths(
  root: HTMLElement,
  frames: readonly RegisteredMetaFrame[],
): readonly number[] {
  const owned = new Set(frames.map((frame) => frame.element));
  return metaRowElements(root).filter((element) =>
    !owned.has(element) && !element.hidden &&
    element.getClientRects().length > 0
  ).map((element) => element.getBoundingClientRect().width);
}

/** Registration owns membership; consumers never discover arbitrary DOM roots. */
export function createMetaRowRegistry(notify: () => void): MetaRowRegistry & {
  frames: Set<RegisteredMetaFrame>;
} {
  const frames = new Set<RegisteredMetaFrame>();
  return {
    frames,
    notify,
    register(frame) {
      frames.add(frame);
      notify();
      return () => {
        frames.delete(frame);
        notify();
      };
    },
  };
}

/** DOM order, not mount order, defines the lead and equal-rank tie breaks. */
export function orderedMetaFrames(
  root: HTMLElement,
  frames: Iterable<RegisteredMetaFrame>,
): RegisteredMetaFrame[] {
  return Array.from(frames).filter((frame) =>
    frame.element.parentElement === root
  )
    .sort((a, b) => {
      const position = a.element.compareDocumentPosition(b.element);
      // DOCUMENT_POSITION_FOLLOWING; no global DOM is needed by unit consumers.
      return position & 4 ? -1 : position & 2 ? 1 : 0;
    });
}

/** Fit only explicitly owned frames, keeping each child and its focus mounted. */
export function fitMetaFrames(
  frames: readonly RegisteredMetaFrame[],
  options: {
    available(): number;
    gap: number;
    fixedWidths?: readonly number[];
    reflowLead?: boolean;
    intrinsic?(width: number): void;
  },
): MetaRowSettledSnapshot {
  const fixedWidths = options.fixedWidths ?? [];
  const children = frames.map((frame) => frame.element);
  const byYield = frames.map((frame, index) => ({
    frame,
    rank: frame.rank() ?? index + 1,
    required: frame.required(),
    index,
  })).sort((a, b) => b.rank - a.rank || b.index - a.index);
  for (const item of children) {
    item.hidden = false;
    item.classList.remove("is-compact", "is-own-line");
  }
  const widths = new Map(children.map((item) => [
    item,
    item.getBoundingClientRect().width,
  ]));
  const total = () => {
    const visible = [...widths.values(), ...fixedWidths];
    return visible.reduce((sum, width) => sum + width, 0) +
      Math.max(0, visible.length - 1) * options.gap;
  };
  options.intrinsic?.(total());
  const available = options.available();
  const overflows = () => total() > available + 0.5;
  const lead = children[0];
  if (
    options.reflowLead && lead &&
    reflowMetaLead(total(), available, children.length + fixedWidths.length)
  ) {
    lead.classList.add("is-own-line");
    widths.delete(lead);
  }
  const compact = (frame: RegisteredMetaFrame) => {
    if (!frame.canCompact()) return;
    frame.element.classList.add("is-compact");
    widths.set(frame.element, frame.element.getBoundingClientRect().width);
  };
  for (const { frame, required } of byYield) {
    if (!overflows()) break;
    if (!widths.has(frame.element)) continue;
    if (!required) compact(frame);
  }
  for (const { frame, required } of byYield) {
    if (!overflows()) break;
    if (!widths.has(frame.element)) continue;
    if (required) compact(frame);
    else {
      frame.element.hidden = true;
      widths.delete(frame.element);
    }
  }
  return {
    available: options.available(),
    gap: options.gap,
    fixedWidths,
    children: children.map((item) => ({
      width: item.hidden
        ? 0
        : widths.get(item) ?? item.getBoundingClientRect().width,
      hidden: Boolean(item.hidden),
      compact: item.classList.contains("is-compact"),
      ownLine: item.classList.contains("is-own-line"),
    })),
  };
}

/** A leading label only takes its own line if there are facts to move beside it. */
export function reflowMetaLead(
  contentWidth: number,
  availableWidth: number,
  itemCount: number,
): boolean {
  return itemCount > 1 && contentWidth > availableWidth + 0.5;
}

/** Suppress self-triggered ResizeObserver loops when post-fit geometry matches. */
export function metaRowSettledUnchanged(
  previous: MetaRowSettledSnapshot,
  current: MetaRowSettledSnapshot,
  epsilon = 0.5,
): boolean {
  const previousFixed = previous.fixedWidths ?? [];
  const currentFixed = current.fixedWidths ?? [];
  if (
    Math.abs(previous.available - current.available) > epsilon ||
    Math.abs(previous.gap - current.gap) > epsilon ||
    previous.children.length !== current.children.length ||
    previousFixed.length !== currentFixed.length ||
    previousFixed.some((width, index) =>
      Math.abs(width - currentFixed[index]) > epsilon
    )
  ) return false;
  return previous.children.every((child, index) => {
    const next = current.children[index];
    return child.hidden === next.hidden &&
      child.compact === next.compact &&
      child.ownLine === next.ownLine &&
      Math.abs(child.width - next.width) <= epsilon;
  });
}
