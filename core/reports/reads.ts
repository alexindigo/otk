// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import type { HarnessCore, SessionIndexView } from "@otk/harness";
import type { PermissionRequest } from "@otk/protocol";
import type { ReportBridge } from "./bridge.ts";

export interface ReportedReads extends ReportBridge {
  ensureRequestCoverage?(
    session: string,
    kind: "permission" | "question" | "form",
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

export function reportedPermissions(
  core: HarnessCore,
  id: string,
): PermissionRequest[] | undefined {
  return reportedReads(core)?.requestViews(id).flatMap(function permission(op) {
    return op.op === "permission.upsert" ? [op.request] : [];
  });
}

/** Positive evidence is usable at once; an empty projection proves absence
 * only once the scope's permission coverage is complete. Undefined tells the
 * caller to read native instead of acting on unproven absence. */
export function provenReportedPermissions(
  core: HarnessCore,
  id: string,
): PermissionRequest[] | undefined {
  const rows = reportedPermissions(core, id);
  if (!rows) return;
  return rows.length || reportedReads(core)?.requestsCovered(id, "permission")
    ? rows
    : undefined;
}

/** A hosted adapter can answer retained reads even without legacy write ports. */
export function hostsReportedReads(core: HarnessCore): boolean {
  return reporting.has(core);
}

/** Prior activity is a host-side request to inventory specific native IDs. */
export function inventoryReferences(index?: SessionIndexView): SessionID[] {
  return (index?.snapshotEntries() ?? []).flatMap(function active(row) {
    return !row.deleted && (row.status !== "idle" || row.attention.error ||
        row.attention.permissions || row.attention.questions)
      ? [row.id as SessionID]
      : [];
  });
}
