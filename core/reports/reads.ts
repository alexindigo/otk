// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessCore } from "@otk/harness";
import type { ReportBridge } from "./bridge.ts";

export interface ReportedReads extends ReportBridge {
  ensureRequestCoverage?(
    session: string,
    kind: "permission" | "question",
    signal?: AbortSignal,
  ): Promise<void>;
}

/** The composition host associates OTK read projections with its hosted core. */
const reporting = new WeakMap<HarnessCore, () => ReportedReads | undefined>();

export function bindReportedReads(
  core: HarnessCore,
  active: () => ReportedReads | undefined,
): void {
  reporting.set(core, active);
}

export function reportedReads(core: HarnessCore): ReportedReads | undefined {
  return reporting.get(core)?.();
}

/** A hosted adapter can answer retained reads even without legacy write ports. */
export function hostsReportedReads(core: HarnessCore): boolean {
  return reporting.has(core);
}
