// SPDX-License-Identifier: LGPL-3.0-only
import { primaryIsBusy } from "./prompt/composer-rules.ts";
import type { UnsettledPaint } from "./Unsettled.tsx";

/** Combine owner progress and unsettled presentation at the primary face. */
export function primaryActionBusy(
  state: { pending: boolean },
  unsettled?: UnsettledPaint,
): "true" | "false" {
  return unsettled ? "true" : primaryIsBusy(state);
}
