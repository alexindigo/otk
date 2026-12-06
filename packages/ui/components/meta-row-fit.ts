// SPDX-License-Identifier: LGPL-3.0-only

/** A leading label only takes its own line if there are facts to move beside it. */
export function reflowMetaLead(
  contentWidth: number,
  availableWidth: number,
  itemCount: number,
): boolean {
  return itemCount > 1 && contentWidth > availableWidth + 0.5;
}
