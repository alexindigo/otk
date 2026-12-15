// SPDX-License-Identifier: LGPL-3.0-only
import { reconcileKeyed } from "./reconcile-keyed.ts";
import type { createWindow, WindowRange } from "./window.ts";

export interface WindowLayout {
  range: WindowRange;
  items: readonly { key: string; before: number }[];
  after: number;
  inlineSize: number;
}

/** Publish one coherent measured plan, allocating no changed leaf for an
 * equal range, row spacer or trailing spacer. Measurement leases are not
 * inputs: only the committed extent and currently demanded keys are. */
export function windowLayout(
  model: ReturnType<typeof createWindow>,
  observed: WindowRange,
  previous?: WindowLayout,
): WindowLayout {
  const keys = reconcileKeyed(
    previous?.range.visibleKeys,
    observed.visibleKeys,
    (key) => key,
  );
  const range = previous?.range.visibleKeys === keys &&
      previous.range.start === observed.start &&
      previous.range.end === observed.end &&
      previous.range.before === observed.before &&
      previous.range.after === observed.after
    ? previous.range
    : { ...observed, visibleKeys: keys };
  let end = 0;
  const wanted = keys.map((key) => {
    const start = model.offset(key)!;
    const row = { key, before: start - end };
    end = start + model.size(key);
    return row;
  });
  const items = reconcileKeyed(previous?.items, wanted, (item) => item.key);
  const after = model.total() - end, inlineSize = model.inlineSize();
  return previous?.range === range && previous.items === items &&
      previous.after === after && previous.inlineSize === inlineSize
    ? previous
    : { range, items, after, inlineSize };
}
