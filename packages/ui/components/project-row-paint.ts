// SPDX-License-Identifier: LGPL-3.0-only
import { choicePaint, type UnsettledPaint } from "./Unsettled.tsx";

export function projectRowPaint(
  requestedInactive: boolean | undefined,
  collectionUnsettled?: boolean,
): UnsettledPaint | undefined {
  if (requestedInactive !== undefined) return choicePaint(true);
  return collectionUnsettled
    ? { settled: "var(--otk-fg-2)", requested: "var(--otk-fg)" }
    : undefined;
}
