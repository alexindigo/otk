// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExecutionOwnerKind,
  ExecutionProfileStatus,
  SessionMetadata,
} from "@otk/protocol";
import type { ProgramsReplica } from "./programs.ts";
import type { SidecarState } from "./sidecars.ts";

export interface ExecutionIndicator {
  kind: Exclude<ExecutionOwnerKind, "host-default">;
  name: string;
  status?: ExecutionProfileStatus;
  template?: string;
  count?: number;
  source?: string;
}

export function executionIndicator(
  server: SidecarState | undefined,
  programs: ProgramsReplica,
  session?: Pick<SessionMetadata, "owner" | "ownerKind" | "ownerSource">,
  projectID?: string,
): ExecutionIndicator | undefined {
  if (!server?.roster || server.roster.instances.length <= 1) return;
  const instance = server.roster.instances.find((row) =>
    row.id === session?.owner
  );
  const project = projectID ? programs.effective(projectID) : undefined;
  const kind = session
    ? session.ownerKind ??
      (instance?.container ? "container-default" : "host-default")
    : project?.targetKind;
  if (!kind || kind === "host-default") return;
  const profile = session
    ? programs.profile(session.owner)
    : programs.profile(project?.targetProfile);
  const status = instance?.container?.status;
  return {
    kind,
    name: kind === "host-custom"
      ? "Host (this server's opencode)"
      : `${profile?.label ?? instance?.label ?? "Execution"} container`,
    status: kind === "host-custom" ? undefined : profile?.status ??
      (status === "restarting" ? "reconnecting" : status) ?? "stopped",
    template: profile?.templateLabel,
    count: kind === "host-custom"
      ? project?.explicitHostSessions
      : profile?.sessions,
    source: session ? session.ownerSource : project?.targetOwner?.source,
  };
}
