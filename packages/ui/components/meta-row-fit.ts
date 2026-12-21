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
  if (
    Math.abs(previous.available - current.available) > epsilon ||
    Math.abs(previous.gap - current.gap) > epsilon ||
    previous.children.length !== current.children.length
  ) return false;
  return previous.children.every((child, index) => {
    const next = current.children[index];
    return child.hidden === next.hidden &&
      child.compact === next.compact &&
      child.ownLine === next.ownLine &&
      Math.abs(child.width - next.width) <= epsilon;
  });
}
