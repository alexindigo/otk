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
/** One measured snapshot; required values may shrink, never disappear. */
export function fitOverflow(input: {
  keys: readonly string[];
  widths: ReadonlyMap<string, number>;
  available: number;
  required: readonly string[];
  preferred?: readonly string[];
  moreWidth: number;
  gap: number;
  compactWidths?: ReadonlyMap<string, number>;
  scrollRequired?: boolean;
  preserveTitle?: string;
}): {
  visible: string[];
  overflow: string[];
  mode?: "full" | "compact" | "collapsed" | "scroll";
  widths?: ReadonlyMap<string, number>;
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
      ...(input.compactWidths ? { mode: "full" as const } : {}),
    };
  }
  if (input.compactWidths) {
    const compact = new Map(
      keys.map((key) => [key, input.compactWidths!.get(key) ?? width(key)]),
    );
    let visible = [...keys];
    let overflow: string[] = [];
    let mode: "compact" | "collapsed" = "compact";
    if (
      input.preserveTitle !== undefined &&
      [...compact.values()].reduce((sum, w) => sum + w, 0) +
            Math.max(0, keys.length - 1) * gap > available
    ) {
      visible = keys.filter((key) => input.required.includes(key));
      overflow = keys.filter((key) => !input.required.includes(key));
      if (overflow.length) mode = "collapsed";
    }
    const widths = new Map(visible.map((key) => [key, compact.get(key)!]));
    const more = overflow.length ? input.moreWidth + gap : 0;
    let spare = available - more - Math.max(0, visible.length - 1) * gap -
      [...widths.values()].reduce((a, b) => a + b, 0);
    if (spare < 0) {
      if (input.preserveTitle !== undefined && input.scrollRequired) {
        return { visible, overflow, mode: "scroll" };
      }
      const required = keys.filter((key) => input.required.includes(key));
      if (input.scrollRequired && required.length === keys.length) {
        return { visible: required, overflow: [], mode: "scroll" };
      }
      return {
        visible: required,
        overflow: keys.filter((key) => !input.required.includes(key)),
        mode: required.length === keys.length ? "compact" : "collapsed",
        widths: new Map(required.map((key) => [key, widths.get(key)!])),
      };
    }
    const preferred = input.preserveTitle;
    if (preferred !== undefined && widths.has(preferred)) {
      const base = widths.get(preferred)!;
      const extra = Math.max(0, Math.min(spare, width(preferred) - base));
      widths.set(preferred, base + extra);
      spare -= extra;
    }
    let growing = visible.filter((key) => widths.get(key)! < width(key));
    while (spare > 0.1 && growing.length) {
      const share = spare / growing.length;
      for (const key of growing) {
        const add = Math.min(share, width(key) - widths.get(key)!);
        widths.set(key, widths.get(key)! + add);
        spare -= add;
      }
      growing = growing.filter((key) => widths.get(key)! + 0.1 < width(key));
    }
    return { visible, overflow, mode, widths };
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

/** The fit mode selects the title treatment; a short title cannot opt out
 * of the compact treatment while its row is compact. */
export function compactOverflowTitle(
  mode: ReturnType<typeof fitOverflow>["mode"],
  key: string,
  preserveTitle?: string,
  compactPaging = false,
): boolean {
  if (key === preserveTitle) return false;
  return mode === "compact" || mode === "collapsed" ||
    (mode === "scroll" && compactPaging);
}
