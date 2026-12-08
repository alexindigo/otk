// SPDX-License-Identifier: LGPL-3.0-only
import type { RpcExecutionPolicy } from "./types.ts";
import type { RpcMethod } from "@otk/protocol";
import { ExecutionFailure } from "./failures.ts";

export type RequestLane = "action" | "foreground" | "background";
export type AdmissionClass = "interactive" | "background";

// Reloadable RPCs which serve a control or a causally required follow-up.
// Other reads are speculative unless their exact target is selected.
const interactiveReads: ReadonlySet<string> = new Set<RpcMethod>([
  "storage.reconcile",
  "session.get",
  "session.outbox.check",
  "session.outbox.input",
  "session.outbox.status",
  "session.outbox.stopped",
  "permission.list",
  "form.list",
  "permission.project.get",
  "permission.activity",
  "projects.scan",
  "project.settings",
  "execution.get",
  "signing.state",
  "providers.list",
  "providers.status",
  "providers.tools",
  "providers.tool.refresh",
  "history.list",
  "history.prompt",
  "history.messages",
  "history.attachments",
  "savedBranches.list",
  "savedBranches.summary",
  "savedBranches.read",
  "savedBranches.importStatus",
  "images.list",
  "find.files",
  "frecency.list",
  "source.get",
  "usage.get",
  "file.stat",
  "file.preview",
  "file.images",
  "terminal.list",
]);
const selectedReads: ReadonlySet<string> = new Set<RpcMethod>([
  "session.children",
  "session.messages",
]);

/** Selected reads need their validated session scope before load refusal. */
export function needsAdmissionScope(
  method: string,
  selected?: string,
): boolean {
  return selected !== undefined && selectedReads.has(method);
}

interface AdmissionTarget {
  method: string;
  sessionID?: string | null;
  selected?: string;
}

/** Reloadable work may opt into foreground service; effects cannot opt out. */
export function requestLane(
  policy: Pick<RpcExecutionPolicy<never, unknown>, "kind" | "foreground">,
  target?: AdmissionTarget,
): RequestLane {
  switch (policy.kind) {
    case "local":
    case "prepared-local":
    case "native":
      return "action";
    case "read":
    case "lease":
      return policy.foreground || (target && (
          interactiveReads.has(target.method) ||
          selectedReads.has(target.method) && target.selected !== undefined &&
            target.sessionID === target.selected
        ))
        ? "foreground"
        : "background";
  }
}

export function admissionClass(lane: RequestLane): AdmissionClass {
  return lane === "background" ? lane : "interactive";
}

/** Only reloadable background work can be refused for contention. */
export function admitBackgroundRead(
  lane: "background",
  overBudget: boolean,
): void {
  if (lane !== "background") throw new TypeError("Not background work");
  if (overBudget) {
    throw new ExecutionFailure({
      code: "request.capacity",
      retry: "same-intent",
    });
  }
}

interface RequestLoad {
  active: number;
  bytes: number;
}

/** Only resident background entries own this budget. A
 * completed receipt remains replayable without reserving an active slot. */
export class RequestAdmission {
  #loads = new Map<string, RequestLoad>();

  adjust(principal: string, active: number, bytes: number): void {
    if (!active && !bytes) return;
    const load = this.#loads.get(principal) ?? { active: 0, bytes: 0 };
    load.active += active;
    load.bytes += bytes;
    if (load.active || load.bytes) this.#loads.set(principal, load);
    else this.#loads.delete(principal);
  }

  full(principal: string, limit: number): boolean {
    return (this.#loads.get(principal)?.active ?? 0) >= limit;
  }

  fits(principal: string, available: number, replacement: number): boolean {
    return (this.#loads.get(principal)?.bytes ?? 0) + replacement <= available;
  }

  clear(): void {
    this.#loads.clear();
  }
}
