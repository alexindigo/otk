// SPDX-License-Identifier: LGPL-3.0-only

import type { ToastItem } from "./toast.ts";

export interface StackSlot {
  item: ToastItem;
  vacant: boolean;
}

/** Keep the intrinsic space of a removed card while a survivor sits above it.
 * An explicit page change starts a fresh layout. */
export function stackSlots(
  previous: readonly StackSlot[],
  visible: readonly ToastItem[],
  live: readonly ToastItem[],
): StackSlot[] {
  const id = ({ note }: ToastItem) => note.id;
  const next = new Map(visible.map((item) => [id(item), item]));
  const active = new Set(live.map(id));
  const slots = previous.flatMap(({ item }) => {
    const key = id(item);
    const replacement = next.get(key);
    if (replacement) {
      next.delete(key);
      return [{ item: replacement, vacant: false }];
    }
    return active.has(key) ? [] : [{ item, vacant: true }];
  });
  const first = slots.findIndex((slot) => !slot.vacant);
  // Trim only on the free edge; nothing that remains visible is displaced.
  return [
    ...Array.from(next.values(), (item) => ({ item, vacant: false })),
    ...(first < 0 ? [] : slots.slice(first)),
  ];
}
