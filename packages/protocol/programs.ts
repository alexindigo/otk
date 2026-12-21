// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectMoveTarget, ProjectOrderFrame } from "./project-order.ts";

export const containerPathFields = ["mounts", "shared", "readonly"] as const;
export type ContainerPathField = typeof containerPathFields[number];
export type ContainerPaths = Readonly<
  Record<ContainerPathField, readonly string[]>
>;

export interface ContainerPathEdit {
  field: ContainerPathField;
  add?: readonly string[];
  remove?: readonly string[];
}

export type TemplatePathEdit = ContainerPathEdit & {
  template: string;
  revision: string;
};
export type ExecutionPathEdit =
  & ContainerPathEdit
  & ({ instance: string } | { scope: ExecutionScope });

export interface EffectiveContainerPath {
  field: ContainerPathField;
  path: string;
  source: "template" | "instance-add";
  removedFromTemplate?: true;
  redundant?: "already-in-template" | "not-in-template";
}

export interface TemplatePathEditor {
  paths?: ContainerPaths;
  revision?: string;
  editable?: boolean;
  editError?: string;
}

/** Aggregate identity of the final, unassigned section ("Other"). */
export const OTHER_PROGRAM_ID = "none";

/** Server-scoped startup setting; not an inbox/membership identity. */
export const OTHER_CONTAINER_PROGRAM = "other";

export type ProgramContainerAction =
  | { program: typeof OTHER_CONTAINER_PROGRAM }
  | { scope: ExecutionScope }
  | { instance: string };

export type ContainerTemplateStatus = {
  templateChanged?: readonly string[];
  templateError?: string;
};

export interface ProgramContainer {
  program: typeof OTHER_CONTAINER_PROGRAM;
  container: boolean;
  template: string;
}

export type ExecutionScope =
  | { kind: "program" | "project"; id: string }
  | { kind: "other"; id: typeof OTHER_CONTAINER_PROGRAM };

export type ExecutionSetting =
  | { mode: "inherit" }
  | { mode: "host"; template?: string }
  | { mode: "container"; template: string };

/** Scope + template identify the desired profile, not a running instance. */
export type DesiredExecution =
  | { mode: "host"; scope?: ExecutionScope }
  | { mode: "container"; scope: ExecutionScope; template: string };

export type ExecutionSet = { scope: ExecutionScope } & ExecutionSetting;
export type ExecutionOwnerKind =
  | "host-default"
  | "host-custom"
  | "container-default"
  | "container-custom";

/** Placement provenance. This does not track later setting changes. */
export interface ExecutionOwner {
  kind: ExecutionOwnerKind;
  source: string;
}

export interface ExecutionState {
  scope: ExecutionScope;
  setting: ExecutionSetting;
  desired: DesiredExecution;
  targetKind?: ExecutionOwnerKind;
  targetOwner?: ExecutionOwner;
  targetProfile?: string;
  /** Live roots placed explicitly on Host in this canonical project. */
  explicitHostSessions?: number;
  parentScope?: ExecutionScope;
  label?: string;
  directory?: string;
}

export type ExecutionProfileStatus =
  | Exclude<ProgramContainerStatus, "restarting">
  | "reconnecting";

export interface ContainerDrainSummary {
  id: string;
  role: "source" | "target";
  peerInstance: string;
  state: "starting" | "active" | "completed" | "cancelled" | "failed";
  moved: number;
  busy: number;
  blocked: number;
  remaining: number;
  missingModels?: readonly string[];
  blockedReason?: string;
  warning?: string;
  error?: string;
}

export interface ExecutionProfile extends ContainerTemplateStatus {
  key: string;
  instance?: string;
  /** Name of the owning scope; the template label is a separate fact. */
  label: string;
  template: string;
  templateLabel: string;
  scope: ExecutionScope;
  scopes: readonly ExecutionScope[];
  status: ExecutionProfileStatus;
  generation?: number;
  staged?: boolean;
  drain?: ContainerDrainSummary;
  sessions: number;
  projectSessions?: Readonly<Record<string, number>>;
  fact?: string;
  failure?: import("./requests.ts").PublicFailure;
  controls: boolean;
  effectivePaths?: readonly EffectiveContainerPath[];
}

export interface ExecutionConflict {
  t: "execution.conflict";
  survivor: string;
  retired: string;
  survivorName?: string;
  retiredName?: string;
  directory: string;
  kept: ExecutionSetting;
  discarded: ExecutionSetting;
  pathsConflict?: true;
}

export type ProgramTemplate =
  & TemplatePathEditor
  & ({
    name: string;
    label: string;
    readonly kind: "bundled" | "injected";
    opencode?: string;
    claude?: string;
    network: "host" | "pasta";
    mounts: readonly string[];
  } | { name: string; error: string });

export type ProgramContainerStatus =
  | "not-started"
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
  livePlacement?: boolean;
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
  program: string;
  by: "user" | "auto";
}

/** A mutation can carry the same owner publication without an extra read. */
export interface CollectionProjectionReceipt {
  projection?: {
    programs?: ProgramsFrame;
    order?: ProjectOrderFrame;
  };
}
export interface PlaceProjection {
  id: string;
  label: string;
  kind: string;
  status: string;
  epoch: number;
  problem?: import("./requests.ts").PublicFailure;
}

export interface ProgramsFrame {
  t: "programs";
  revision: number;
  auto: boolean;
  programs: Program[];
  /** Effective membership. A missing project belongs to Other. */
  members: Record<string, ProgramMembership>;
  containerSettings?: ProgramContainerSettings;
  execution?: readonly ExecutionState[];
  profiles?: readonly ExecutionProfile[];
  places?: readonly PlaceProjection[];
}
export interface ProgramCreate {
  name: string;
  projects?: string[];
}
export type ProgramMove = { id: string } & ProjectMoveTarget;
export type ProgramAssign = {
  project: string;
  /** Null clears the choice; the server derives the effective program. */
  program: string | null;
} & (ProjectMoveTarget | { before?: never; after?: never });
