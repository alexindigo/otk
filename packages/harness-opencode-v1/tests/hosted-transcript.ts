// SPDX-License-Identifier: LGPL-3.0-only
import { hostedMessage } from "../../../tests/support/hosted-registration.ts";
import { partFactToPart } from "../../../core/reports/bridge.ts";
import { mapMessage as nativeMessage, mapPart as nativePart } from "../map.ts";

/** Native fixtures assert the existing wire presentation through its owner. */
export function mapMessage(...args: Parameters<typeof nativeMessage>) {
  return hostedMessage(nativeMessage(...args));
}

export function mapPart(...args: Parameters<typeof nativePart>) {
  return partFactToPart(nativePart(...args));
}
