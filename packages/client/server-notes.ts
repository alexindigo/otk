// SPDX-License-Identifier: LGPL-3.0-only
import type { Note } from "./notifications.ts";
import {
  SERVER_DISMISS_OUTAGE,
  SERVER_RELOAD,
  SERVER_RELOAD_LABEL,
  type ServerCardCheck,
  serverProblem,
} from "./server-continuity.ts";
import type { SidecarState } from "./sidecars.ts";

export function noteServerCheck(note: Note): ServerCardCheck | undefined {
  return note.kind === "server"
    ? note.detail as ServerCardCheck | undefined
    : undefined;
}

export function serverNote(
  { id, label, continuity }: Pick<SidecarState, "id" | "label" | "continuity">,
  local: boolean,
): Note | undefined {
  const owner = local ? "OTK" : label;
  const problem = serverProblem(continuity, owner);
  if (problem) {
    const check = problem.check;
    const action = check?.kind === "waiting"
      ? {
        label: "Check now",
        description: "Check the connection now. Your drafts stay.",
      }
      : check?.kind === "checking"
      ? { label: "Checking...", description: "Checking the connection." }
      : {
        label: SERVER_RELOAD_LABEL,
        description: check && "Reload this page. Your drafts stay.",
      };
    return {
      id: `server/${id}`,
      kind: "server",
      operation: { sidecarId: id, label: owner },
      lifetime: "sticky",
      title: problem.title,
      body: problem.refusal ??
        (problem.outage ? "Your drafts stay in this page." : problem.body),
      // Sidecar state may be a reactive proxy; publish a plain data snapshot.
      ...(check && { detail: { ...check } }),
      ...(problem.outage && {
        dismissAction: {
          label: "Dismiss notification",
          command: SERVER_DISMISS_OUTAGE,
          args: { sidecarId: id, since: problem.outage.since },
        },
      }),
      dismissalKey: problem.key,
      actions: [{
        ...action,
        command: SERVER_RELOAD,
        args: { sidecarId: id },
        default: true,
      }],
    };
  }
  const restart = continuity?.kind === "live" && continuity.restarted;
  if (restart) {
    return {
      id: `server/${id}`,
      kind: "info",
      title: restart.updated
        ? `${owner} was updated`
        : local
        ? "OTK server restarted"
        : `${label} restarted`,
      body: "Reconnected",
      dismissalKey: `restarted:${restart.instance}`,
      actions: [],
    };
  }
}
