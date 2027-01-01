// SPDX-License-Identifier: LGPL-3.0-only
import type { WindowAnchor } from "@otk/client";

type Footprint = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

/** Remap a retired scroll anchor to its fold/leading-work owner before neighbor fallback. */
export function remapRetiredAnchor(input: {
  anchor: WindowAnchor;
  included: ReadonlySet<string>;
  anchorable: (key: string) => boolean;
  remapAnchor?: (key: string) => string | undefined;
  connectedRowStart: (key: string) => number | undefined;
  viewportTop: () => number;
  previous?: readonly string[];
  measuredNeighbor: (key: string) => boolean;
  rowStart: (key: string) => number | undefined;
}): WindowAnchor | undefined {
  const { anchor, included, anchorable } = input;
  if (included.has(anchor.key) && anchorable(anchor.key)) return anchor;
  const ownerKey = input.remapAnchor?.(anchor.key);
  if (
    ownerKey && ownerKey !== anchor.key && included.has(ownerKey) &&
    anchorable(ownerKey)
  ) {
    const ownerStart = input.connectedRowStart(ownerKey);
    return {
      key: ownerKey,
      offset: ownerStart !== undefined
        ? Math.max(0, input.viewportTop() - ownerStart)
        : 0,
    };
  }
  const at = input.previous?.indexOf(anchor.key) ?? -1;
  const neighbor =
    input.previous?.slice(at + 1).find((key) => input.measuredNeighbor(key)) ??
      [...input.previous?.slice(0, at) ?? []].reverse().find((key) =>
        input.measuredNeighbor(key)
      );
  const base = neighbor ? input.rowStart(neighbor) : undefined;
  return neighbor && base !== undefined
    ? { key: neighbor, offset: input.viewportTop() - base }
    : undefined;
}

/** A committed final row stays eligible for tail compensation while re-measuring. */
export function isCommittedTrailingRow(input: {
  key: string | undefined;
  currentLastKey: string | undefined;
  connected: boolean;
  contained: boolean;
  measured: boolean;
}): boolean {
  return input.key !== undefined &&
    input.key === input.currentLastKey &&
    input.connected &&
    input.contained &&
    input.measured;
}

/** Inspect only live incumbents that measured demand would otherwise retire. */
export function retainMountedRows(
  previous: readonly string[],
  admitted: readonly string[],
  live: ReadonlySet<string>,
  footprint: (key: string) => Footprint | undefined,
  viewport: () => Footprint,
): string[] {
  const retained: string[] = [], wanted = new Set(admitted);
  let clip: Footprint | undefined;
  for (const key of previous) {
    if (wanted.has(key) || !live.has(key)) continue;
    const row = footprint(key);
    if (!row) continue;
    clip ??= viewport();
    if (
      clip.top >= clip.bottom ||
      Math.max(row.left, clip.left) >= Math.min(row.right, clip.right)
    ) continue;
    // A zero-height row can receive content at either closed edge. Nonempty
    // rows must actually intersect; touching the clip alone is not occupancy.
    if (
      row.top === row.bottom
        ? row.top >= clip.top && row.top <= clip.bottom
        : row.top < clip.bottom && row.bottom > clip.top
    ) retained.push(key);
  }
  return retained;
}
