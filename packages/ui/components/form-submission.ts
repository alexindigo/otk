// SPDX-License-Identifier: LGPL-3.0-only
import type { FormIntentState } from "@otk/client";

export function pendingFormFieldValue(
  state: FormIntentState<FormData>,
  name: string,
): string | undefined {
  const value = state.pending ? state.captured?.get(name) : undefined;
  return typeof value === "string" ? value : undefined;
}
