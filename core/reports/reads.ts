// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessCore } from "@otk/harness";
import type { PermissionRequest } from "@otk/protocol";
import type { ReportBridge } from "./bridge.ts";

/** The composition host associates OTK read projections with its hosted core. */
const reporting = new WeakMap<HarnessCore, () => ReportBridge | undefined>();

export function bindReportedReads(
  core: HarnessCore,
  active: () => ReportBridge | undefined,
): void {
  reporting.set(core, active);
}

export function reportedReads(core: HarnessCore): ReportBridge | undefined {
  return reporting.get(core)?.();
}

export function reportedPermissions(
  core: HarnessCore,
  id: string,
): PermissionRequest[] | undefined {
  return reportedReads(core)?.requestViews(id).flatMap(function permission(op) {
    return op.op === "permission.upsert" ? [op.request] : [];
  });
}

export function currentReportedPermissions(
  core: HarnessCore,
  id: string,
): PermissionRequest[] | undefined {
  const reads = reportedReads(core);
  if (!reads?.permissionsCurrent(id)) return undefined;
  return reads.requestViews(id).flatMap(function permission(op) {
    return op.op === "permission.upsert" ? [op.request] : [];
  });
}

/** A hosted adapter can answer retained reads even without legacy write ports. */
export function hostsReportedReads(core: HarnessCore): boolean {
  return reporting.has(core);
}
