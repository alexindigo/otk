// SPDX-License-Identifier: LGPL-3.0-only
import type { FailurePresentation } from "@otk/client";

interface NoticeDetails {
  /** Text already supplied by the notice summary, before opening Details. */
  shown: readonly (string | undefined)[];
  reason: string;
  target?: string;
  failure?: Pick<FailurePresentation, "recovery" | "details"> & {
    value?: Pick<FailurePresentation["value"], "diagnosticID">;
  };
  injected?: boolean;
  referenceOnly?: boolean;
}

/** Validation is a sentinel for the absence of a diagnostic identity. */
export function failureDiagnosticID(id?: string): string | undefined {
  return id !== "validation" ? id : undefined;
}

/** Receipt time and synthetic location labels cannot justify a disclosure. */
export function detailsAddFacts(note: NoticeDetails): boolean {
  if (note.referenceOnly) return false;
  if (note.injected) return true;
  const shown = new Set(note.shown.map((text) => text?.trim()));
  return [
    note.reason,
    note.target,
    note.failure?.recovery,
    note.failure?.details,
    failureDiagnosticID(note.failure?.value?.diagnosticID),
  ].some((value) => {
    const fact = value?.trim();
    return !!fact && !shown.has(fact);
  });
}
