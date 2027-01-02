// SPDX-License-Identifier: LGPL-3.0-only
import type { RpcExecutionPolicy } from "./types.ts";
import type { RpcMethod } from "@otk/protocol";
import type {} from "../http/bootstrap.ts";

export type RequestLane = "action" | "foreground" | "background";
export type AdmissionClass = "interactive" | "background";

// Explicit controls and causally required reads remain interactive. Body
// reservations are decided separately at admission from the owned view.
const interactiveReads: ReadonlySet<string> = new Set<RpcMethod>([
  "bootstrap.session",
  "bootstrap.health",
  "inbox.get",
  "sessions.list",
  "storage.reconcile",
  "storage.usage",
  "navigation.default",
  "tasks.list",
  "tasks.destination",
  "tasks.select",
  "session.get",
  "session.outbox.check",
  "session.outbox.input",
  "session.outbox.status",
  "session.peer.status",
  "session.outbox.stopped",
  "permission.list",
  "question.list",
  "form.list",
  "permission.project.get",
  "permission.activity",
  "projects.scan",
  "project.settings",
  "execution.get",
  "signing.state",
  "providers.list",
  "providers.status",
  "providers.guided",
  "providers.tools",
  "providers.tool.refresh",
  "agents.list",
  "commands.list",
  "models.list",
  "resources.list",
  "catalogs.watch",
  "catalogs.demand",
  "catalogs.refresh",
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
  "session.part",
  "usage.get",
  "file.stat",
  "file.preview",
  "file.images",
  "terminal.list",
  "targets.list",
  "targets.discover",
  "rag.status",
  "rag.search",
  "rag.read",
  "rag.ask",
]);
const selectedReads: ReadonlySet<string> = new Set<RpcMethod>([
  "session.children",
  "session.messages",
]);
const bodyReads: ReadonlySet<string> = new Set<RpcMethod>([
  "session.messages",
  "history.messages",
]);

export function isTranscriptRead(method: string): boolean {
  return bodyReads.has(method);
}

/** Effects have their own ingress lane; reads never queue in that lane. */
export function requestLane(
  policy: Pick<RpcExecutionPolicy<never, unknown>, "kind" | "foreground">,
  target?: { method: string; sessionID?: string | null; selected?: string },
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
