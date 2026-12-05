// SPDX-License-Identifier: LGPL-3.0-only
import type { Note } from "./notifications.ts";
import {
  SERVER_DISMISS_OUTAGE,
  SERVER_RELOAD,
  SERVER_RELOAD_LABEL,
  type ServerCheck,
  serverProblem,
} from "./server-continuity.ts";
import type { SidecarState } from "./sidecars.ts";

type ServerProtection = { kind: "kept" | "refused"; text: string };
export type ServerNotice =
  & { protection: ServerProtection }
  & (
    | { kind: "update"; reload: "advisory" | "required" }
    | { kind: "reachability"; check: ServerCheck }
  );

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object";
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Checked feature boundary for the generic hub's opaque detail port. */
export function noteServerNotice(note: Note): ServerNotice | undefined {
  const detail = note.detail;
  if (note.kind !== "server" || !record(detail)) return;
  const data = detail.protection;
  if (
    !record(data) || (data.kind !== "kept" && data.kind !== "refused") ||
    typeof data.text !== "string"
  ) return;
  const protection = {
    kind: data.kind,
    text: data.text,
  } satisfies ServerProtection;
  if (
    detail.kind === "update" &&
    (detail.reload === "advisory" || detail.reload === "required")
  ) {
    return { kind: "update", reload: detail.reload, protection };
  }
  if (detail.kind !== "reachability" || !record(detail.check)) return;
  const { kind, attempts, nextCheckAt, waitMs } = detail.check;
  if (!finite(attempts)) return;
  if (kind === "checking" || kind === "back") {
    return { kind: "reachability", check: { kind, attempts }, protection };
  }
  if (kind === "waiting" && finite(nextCheckAt) && finite(waitMs)) {
    return {
      kind: "reachability",
      check: { kind, attempts, nextCheckAt, waitMs },
      protection,
    };
  }
}

export function serverNote(
  { id, label, continuity }: Pick<SidecarState, "id" | "label" | "continuity">,
  local: boolean,
): Note | undefined {
  const owner = local ? "OTK" : label;
  const problem = serverProblem(continuity, owner);
  if (problem) {
    const check = problem.outage?.check;
    const text = problem.refusal ??
      (check ? "Your drafts stay in this page." : problem.body);
    const protection: ServerProtection = {
      kind: problem.refusal ? "refused" : "kept",
      text,
    };
    const detail: ServerNotice | undefined = problem.reload
      ? { kind: "update", reload: problem.reload, protection }
      : check
      ? { kind: "reachability", check: { ...check }, protection }
      : undefined;
    const label = check && check.kind !== "back"
      ? "Check now"
      : SERVER_RELOAD_LABEL;
    return {
      id: `server/${id}`,
      kind: "server",
      operation: { sidecarId: id, label: owner },
      lifetime: "sticky",
      title: problem.title,
      body: text,
      ...(detail && { detail }),
      ...(problem.outage && {
        dismissAction: {
          label: "Dismiss notification",
          command: SERVER_DISMISS_OUTAGE,
          args: { sidecarId: id, since: problem.outage.since },
        },
      }),
      dismissalKey: problem.key,
      actions: [{
        label,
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
