// SPDX-License-Identifier: LGPL-3.0-only
type Footprint = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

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
