// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterSetting } from "@otk/protocol";

export function adaptersNeedRestart(items: readonly AdapterSetting[]): boolean {
  return items.some(function differs(item) {
    return item.enabled !== item.applied;
  });
}

export function noAppliedAdapters(
  items: readonly AdapterSetting[] | undefined,
): boolean {
  return !!items && !items.some(function applied(item) {
    return item.applied;
  });
}
