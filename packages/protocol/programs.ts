// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectMoveTarget } from "./project-order.ts";

/** Aggregate identity of the final, unassigned section ("Other"). */
export const OTHER_PROGRAM_ID = "none";

/** Server-scoped startup setting; not an inbox/membership identity. */
export const OTHER_CONTAINER_PROGRAM = "other";

export interface ProgramContainerAction {
  program: typeof OTHER_CONTAINER_PROGRAM;
}

export interface ProgramContainer {
  program: typeof OTHER_CONTAINER_PROGRAM;
  container: boolean;
  template: string;
}

export type ProgramTemplate = {
  name: string;
  label: string;
  opencode: string;
  claude?: string;
  network: "host" | "pasta";
  mounts: readonly string[];
} | { name: string; error: string };

export type ProgramContainerStatus =
  | "starting"
  | "running"
  | "restarting"
  | "stopping"
  | "stopped"
  | "needs-recovery"
  | "error";

export interface ProgramContainerSettings {
  setting: ProgramContainer;
  templates: readonly ProgramTemplate[];
  restartRequired: boolean;
  status?: ProgramContainerStatus;
  controls?: boolean;
  error?: string;
}

export interface Program {
  id: string;
  name: string;
  named: boolean;
  origin: "user" | "auto";
  owner?: string;
}
export interface ProgramMembership {
  program: string | null;
  by: "user" | "auto";
}
export interface ProgramsFrame {
  t: "programs";
  revision: number;
  auto: boolean;
  programs: Program[];
  members: Record<string, ProgramMembership>;
  containerSettings?: ProgramContainerSettings;
}
export interface ProgramCreate {
  name: string;
  projects?: string[];
}
export type ProgramMove = { id: string } & ProjectMoveTarget;
export type ProgramAssign = {
  project: string;
  program: string | null;
} & (ProjectMoveTarget | { before?: never; after?: never });
