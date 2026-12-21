// SPDX-License-Identifier: LGPL-3.0-only
/** Geometry borrowed by layout consumers, never measured again by them. */
export interface ScrollRegionGeometry {
  top: number;
  height: number;
  content: number;
  left: number;
  width: number;
  wide: number;
}

/** Native scroll and committed viewport samples share one publication boundary. */
export function createScrollGeometryPublisher(
  initial: ScrollRegionGeometry,
  deliver: (next: ScrollRegionGeometry) => void,
) {
  let published = initial;
  let committed = false;
  function publish(next: ScrollRegionGeometry, firstCommit = false) {
    if (
      !firstCommit && next.top === published.top &&
      next.height === published.height && next.content === published.content &&
      next.left === published.left && next.width === published.width &&
      next.wide === published.wide
    ) return;
    published = next;
    deliver(next);
  }
  return {
    commit(next: ScrollRegionGeometry) {
      const firstCommit = !committed;
      committed = true;
      publish(next, firstCommit);
    },
    scrollLeft(left: number) {
      if (left !== published.left) publish({ ...published, left });
    },
  };
}

export function revealScrollItem(
  viewport: {
    isConnected: boolean;
    querySelector(selector: string): Pick<Element, "scrollIntoView"> | null;
  } | undefined,
  selector: string,
): void {
  if (!viewport?.isConnected) return;
  viewport.querySelector(selector)?.scrollIntoView({
    inline: "nearest",
    block: "nearest",
  });
}

/** One proportional coordinate system for painting, track clicks and dragging. */
export function scrollbarGeometry(
  viewport: number,
  content: number,
  position: number,
  track: number,
) {
  const maximum = Math.max(0, content - viewport);
  const size = content > 0
    ? Math.min(track, track * viewport / content)
    : track;
  const travel = Math.max(0, track - size);
  const offset = maximum
    ? travel * Math.max(0, Math.min(position, maximum)) / maximum
    : 0;
  return { size, offset, travel, maximum };
}
export function scrollbarPosition(
  offset: number,
  viewport: number,
  content: number,
  track: number,
) {
  const { travel, maximum } = scrollbarGeometry(viewport, content, 0, track);
  return travel ? Math.max(0, Math.min(offset, travel)) / travel * maximum : 0;
}
