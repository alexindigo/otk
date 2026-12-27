// SPDX-License-Identifier: LGPL-3.0-only
/** Root then closest selected ancestors, with cycle-safe original-order fallback. */
export function overflowPreference(
  keys: readonly string[],
  selected: string | undefined,
  parent: (key: string) => string | undefined,
): string[] {
  const order = new Set<string>();
  if (keys[0]) order.add(keys[0]);
  const visited = new Set<string>();
  for (let key = selected; key && !visited.has(key); key = parent(key)) {
    visited.add(key);
    if (key !== selected && keys.includes(key)) order.add(key);
  }
  return [...order, ...keys.filter((key) => !order.has(key))];
}

/** One measured snapshot; required items always stay visible and wrap when needed. */
export function fitOverflow(input: {
  keys: readonly string[];
  widths: ReadonlyMap<string, number>;
  available: number;
  required: readonly string[];
  preferred?: readonly string[];
  moreWidth: number;
  gap: number;
}): {
  visible: string[];
  overflow: string[];
} {
  const { keys, widths, available, gap } = input;
  const width = (key: string) => widths.get(key) ?? 0;
  if (
    keys.reduce((sum, key) => sum + width(key), 0) +
        Math.max(0, keys.length - 1) * gap <= available
  ) {
    return {
      visible: [...keys],
      overflow: [],
    };
  }
  const visible = new Set(input.required.filter((key) => keys.includes(key)));
  let used = [...visible].reduce((sum, key) => sum + width(key), 0) +
    visible.size * gap + input.moreWidth;
  for (const key of [...(input.preferred ?? []), ...keys]) {
    if (visible.has(key) || !keys.includes(key)) continue;
    if (used + width(key) + gap <= available) {
      visible.add(key);
      used += width(key) + gap;
    }
  }
  return {
    visible: keys.filter((key) => visible.has(key)),
    overflow: keys.filter((key) => !visible.has(key)),
  };
}

/** Use the compact face only when one item's natural width exceeds the row. */
export function itemExceedsOverflowRow(
  naturalWidth: number | undefined,
  available: number,
): boolean {
  return available > 0 && naturalWidth !== undefined &&
    naturalWidth > available;
}

export interface OverflowGroup<T> {
  readonly key: string;
  readonly items: readonly T[];
}

/** Partition consecutive items sharing a group key into keyed runs. */
export function groupOverflowItems<T extends { key: string }>(
  items: readonly T[],
  group: (item: T) => string | undefined,
): OverflowGroup<T>[] {
  const groups: OverflowGroup<T>[] = [];
  const counts = new Map<string, number>();
  let currentRaw: string | undefined;
  for (const item of items) {
    const raw = group(item) ?? item.key;
    const last = groups.at(-1);
    if (last && currentRaw === raw) {
      (last.items as T[]).push(item);
    } else {
      const seen = counts.get(raw) ?? 0;
      counts.set(raw, seen + 1);
      const key = seen === 0 ? raw : `${raw}#${seen}`;
      groups.push({ key, items: [item] });
      currentRaw = raw;
    }
  }
  return groups;
}
