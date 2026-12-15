// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContainerDrainSummary,
  type ExecutionOwnerKind,
  type ExecutionProfileStatus,
  instanceLabel,
  type SessionMetadata,
} from "@otk/protocol";
import type { ProgramsReplica } from "./programs.ts";
import type { SidecarState } from "./sidecars.ts";

export interface ExecutionIndicator {
  kind: Exclude<ExecutionOwnerKind, "host-default">;
  name: string;
  instance?: string;
  generation?: number;
  status?: ExecutionProfileStatus;
  drain?: ContainerDrainSummary;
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
  const project = projectID ? programs.effective(projectID) : undefined;
  const profile = programs.profile(
    session ? session.owner : project?.targetProfile,
  );
  const instance = server.roster.instances.find((row) =>
    row.id === (session ? session.owner : profile?.instance)
  );
  const kind = session
    ? session.ownerKind ??
      (instance?.container ? "container-default" : "host-default")
    : project?.targetKind;
  if (!kind || kind === "host-default") return;
  const status = instance?.container?.status;
  return {
    kind,
    name: kind === "host-custom"
      ? instanceLabel({ id: "host", kind: "host" })
      : instanceLabel(
        instance ?? {
          id: session?.owner ?? profile?.instance ?? "",
          kind: "opencode-in-docker",
        },
        profile,
      ),
    instance: kind === "host-custom"
      ? undefined
      : (session?.owner ?? profile?.instance),
    generation: kind === "host-custom" ? undefined : profile?.generation,
    status: kind === "host-custom"
      ? undefined
      : (status === "restarting" ? "reconnecting" : status) ??
        profile?.status ??
        "stopped",
    drain: kind === "host-custom" ? undefined : profile?.drain,
    count: kind === "host-custom"
      ? project?.explicitHostSessions
      : profile?.sessions,
    source: session ? session.ownerSource : project?.targetOwner?.source,
  };
}
