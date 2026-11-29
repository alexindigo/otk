// SPDX-License-Identifier: LGPL-3.0-only
/** Numeric value owns inflection even when display is compact or localised. */
export function countLabel(
  count: number,
  singular: string,
  plural: string = `${singular}s`,
  display: string = String(count),
): string {
  return `${display} ${count === 1 ? singular : plural}`;
}

/** Character counts use lower-case thousands, not the usage ledger's units. */
export function compactCount(count: number): string {
  if (count < 1000) return String(count);
  return `${
    count < 10_000 ? Math.round(count / 100) / 10 : Math.round(count / 1000)
  }k`;
}
