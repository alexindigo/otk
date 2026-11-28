// SPDX-License-Identifier: LGPL-3.0-only
import { sourceRange } from "./lines.ts";

/** Preserve selection endpoints when an enhancement replaces source nodes. */
export function sourceSelected(element: Element): boolean {
  const selection = document.getSelection();
  return element.contains(selection?.anchorNode ?? null) ||
    element.contains(selection?.focusNode ?? null);
}

export function observeSourceSelection(changed: () => void): () => void {
  document.addEventListener("selectionchange", changed);
  return () => document.removeEventListener("selectionchange", changed);
}

export function observeSourceGroup(
  target: Element,
  publish: (visible: boolean) => void,
): () => void {
  const observer = new IntersectionObserver((entries) => {
    publish(
      entries.some((entry) => entry.target === target && entry.isIntersecting),
    );
  }, { rootMargin: "100% 0px", scrollMargin: "100% 0px" });
  observer.observe(target);
  return () => observer.disconnect();
}

/** The raw block can cover many groups. Locate the source nearest the visible
 * midpoint; scroll/resize simply refresh the observation, never the viewport. */
export function observeRawSource(
  target: Element,
  source: () => { text: string; start: number },
  publish: (range?: { start: number; end: number }) => void,
): () => void {
  let disposed = false;
  const demand = (rect: DOMRectReadOnly) => {
    if (disposed) return;
    const { left, right, top, bottom } = rect;
    if (right <= left || bottom <= top || !document.caretPositionFromPoint) {
      publish();
      return;
    }
    const position = document.caretPositionFromPoint(
      (left + right) / 2,
      (top + bottom) / 2,
    );
    if (
      !position || position.offsetNode.nodeType !== Node.TEXT_NODE ||
      !target.contains(position.offsetNode)
    ) return;
    const before = document.createRange();
    before.setStart(target, 0);
    before.setEnd(position.offsetNode, position.offset);
    const { text, start } = source();
    publish(sourceRange(text, start + before.toString().length));
  };
  const intersection = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === target) demand(entry.intersectionRect);
    }
  });
  const refresh = () => {
    if (disposed) return;
    intersection.unobserve(target);
    intersection.observe(target);
  };
  const resize = new ResizeObserver(refresh);
  resize.observe(target);
  intersection.observe(target);
  const options = { capture: true, passive: true } as const;
  document.addEventListener("scroll", refresh, options);
  return () => {
    disposed = true;
    resize.disconnect();
    intersection.disconnect();
    document.removeEventListener("scroll", refresh, options);
  };
}
