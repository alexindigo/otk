// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "../request-metadata.ts";
import type { IntentIdentity } from "../requests.ts";
import type { TaskDestination, TaskRecord } from "../inbox.ts";
import type { SessionStructure } from "../session-list.ts";
export const layoutRequestMetadata: Readonly<Record<string, RequestMetadata>> =
  {
    "navigation.default": { kind: "read", pending: "Opening project" },
    "layout.patch": { kind: "mutation", pending: "Saving layout" },
    "layout.project": {
      kind: "mutation",
      pending: "Saving project tree",
      presentation: "bookkeeping",
    },
    "layout.tree": {
      kind: "mutation",
      pending: "Saving session tree",
      presentation: "bookkeeping",
    },
    "layout.location": {
      kind: "mutation",
      pending: "Saving location",
      presentation: "bookkeeping",
    },
  };
import type { PreferenceRegistry } from "../prefs.ts";
import type { Preferences } from "../preference-contract.ts";
import { isSessionID } from "../session-id.ts";
/** Persisted column widths, shared by validation and interactive consumers. */
export const SHELL_WIDTHS = Object.freeze({
  left: Object.freeze({ min: 160, max: 360, default: 216 }),
  right: Object.freeze({ min: 280, max: 480, default: 320 }),
});
export interface ProjectLocation {
  sidecarId: string;
  directory: string;
  sessionID?: string;
}
/** Shared identity for persisted project-view state and client tree branches. */
export function projectLayoutKey(
  project: { sidecarId?: string; directory: string },
): string {
  return JSON.stringify([project.sidecarId, project.directory]);
}
export interface ShellLayout {
  leftWidth: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  rightWidth?: number;
  rightView?: string;
  discoveredCollapsed?: boolean;
  projectCollapsed?: Record<string, boolean>;
  treeCollapsed?: Record<string, true>;
  projectLocations?: ProjectLocation[];
}
/** Only rail disclosure and panel choice have synchronous local publication. */
export const SHELL_CHROME_FIELDS = [
  "leftCollapsed",
  "rightCollapsed",
  "rightView",
] as const;
export type ShellChromeField = typeof SHELL_CHROME_FIELDS[number];
export type DisclosureLayoutField =
  | "discoveredCollapsed"
  | `project:${string}`
  | `tree:${string}`;
export type ShellLayoutField = ShellChromeField | DisclosureLayoutField;
export interface LayoutRevision {
  readonly epoch: string;
  readonly order: number;
}
export const LAYOUT_SUPERSEDED = "layout.superseded";

/** Only guarded choices have a feature-owned cross-document replay. */
export function isGuardedLayoutChoice(
  method: string,
  params: unknown,
): boolean {
  return (method === "layout.patch" || method === "layout.project" ||
    method === "layout.tree") &&
    !!params && typeof params === "object" &&
    Object.hasOwn(params, "expectedLayout");
}
export interface ShellLayoutCommit {
  readonly order: number;
  readonly request: Readonly<Pick<IntentIdentity, "clientID" | "key">> | null;
}
export type ShellLayoutContinuity = Readonly<
  Record<
    ShellChromeField,
    {
      readonly token: string;
      readonly request: ShellLayoutCommit["request"];
    } | null
  >
>;
/** Latest commit per field within one serving preference owner's lifetime. */
export interface ShellLayoutCommits {
  readonly epoch: string;
  readonly fields: Readonly<
    Partial<Record<ShellLayoutField, ShellLayoutCommit>>
  >;
  /** Durable chrome-only witnesses. Missing means an older peer. */
  readonly continuity?: ShellLayoutContinuity;
}
export type SessionTreeKind = "task" | "ungrouped" | "session";
export function isSessionTreeKind(value: unknown): value is SessionTreeKind {
  return value === "task" || value === "ungrouped" || value === "session";
}
export interface SessionTreeTarget {
  sidecarId: string;
  kind: SessionTreeKind;
  id: string;
}
export function treeLayoutKey(target: SessionTreeTarget): string {
  return JSON.stringify([target.sidecarId, target.kind, target.id]);
}
export interface LayoutPreferences {
  shellLayout: ShellLayout;
}
export type RememberedOutcome =
  | "selected"
  | "closed"
  | "notOpened"
  | "outOfProject"
  | "deleted"
  | "unproven"
  | "ownerUnavailable";

export interface ProjectDefault {
  destination: string | null;
  remembered?: RememberedOutcome;
  taskDestination?: TaskDestination;
  /** Active tasks for the project, delivered immediately on project switch. */
  projectTasks?: TaskRecord[];
  /** Opened session marks for the project's active tasks (`sessionID -> openedAt`). */
  openedSessions?: Record<string, number | null>;
  /** Lightweight metadata for sessions in the selected task. */
  taskSessions?: SessionStructure[];
}
export interface LayoutRpcMethods {
  "navigation.default": {
    params: {
      directory: string;
      preferred?: string;
      attention?: boolean;
      includeDestination?: boolean;
    };
    result: ProjectDefault;
  };
  "layout.patch": {
    params: Partial<ShellLayout> & { expectedLayout?: LayoutRevision };
    result: Preferences;
  };
  "layout.project": {
    params: {
      sidecarId: string;
      directory: string;
      collapsed: boolean;
      expectedLayout?: LayoutRevision;
    };
    result: Preferences;
  };
  "layout.location": { params: ProjectLocation; result: Preferences };
  "layout.tree": {
    params: SessionTreeTarget & {
      collapsed: boolean;
      expectedLayout?: LayoutRevision;
    };
    result: Preferences;
  };
}

export function disclosureLayoutField(
  target: SessionTreeTarget | { sidecarId?: string; directory: string },
): `project:${string}` | `tree:${string}` {
  return "kind" in target
    ? `tree:${treeLayoutKey(target)}`
    : `project:${projectLayoutKey(target)}`;
}
export function isProjectLocation(value: unknown): value is ProjectLocation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const location = value as Record<string, unknown>;
  return Object.keys(location).every((key) =>
    ["sidecarId", "directory", "sessionID"].includes(key)
  ) && typeof location.sidecarId === "string" && !!location.sidecarId &&
    typeof location.directory === "string" && !!location.directory &&
    (location.sessionID === undefined ||
      isSessionID(location.sessionID));
}
export function registerLayoutPreferences(registry: PreferenceRegistry): void {
  registry.register({
    key: "shellLayout",
    label: "Panel layout",
    default: {
      leftWidth: SHELL_WIDTHS.left.default,
      leftCollapsed: false,
      rightCollapsed: true,
      rightWidth: SHELL_WIDTHS.right.default,
      rightView: "",
    },
    validate: (value): value is ShellLayout => {
      if (
        !value || typeof value !== "object" || Array.isArray(value)
      ) return false;
      const layout = value as Record<string, unknown>;
      return Object.keys(layout).every((key) =>
        [
          "leftWidth",
          "leftCollapsed",
          "rightCollapsed",
          "rightWidth",
          "rightView",
          "discoveredCollapsed",
          "projectCollapsed",
          "treeCollapsed",
          "projectLocations",
        ].includes(key)
      ) &&
        typeof layout.leftWidth === "number" &&
        Number.isFinite(layout.leftWidth) &&
        layout.leftWidth >= SHELL_WIDTHS.left.min &&
        layout.leftWidth <= SHELL_WIDTHS.left.max &&
        typeof layout.leftCollapsed === "boolean" &&
        typeof layout.rightCollapsed === "boolean" &&
        (layout.rightWidth === undefined ||
          (typeof layout.rightWidth === "number" &&
            Number.isFinite(layout.rightWidth) &&
            layout.rightWidth >= SHELL_WIDTHS.right.min &&
            layout.rightWidth <= SHELL_WIDTHS.right.max)) &&
        (layout.discoveredCollapsed === undefined ||
          typeof layout.discoveredCollapsed === "boolean") &&
        (layout.projectCollapsed === undefined ||
          (!!layout.projectCollapsed &&
            typeof layout.projectCollapsed === "object" &&
            !Array.isArray(layout.projectCollapsed) &&
            Object.values(layout.projectCollapsed).every((value) =>
              typeof value === "boolean"
            ))) &&
        (layout.projectLocations === undefined ||
          (Array.isArray(layout.projectLocations) &&
            layout.projectLocations.every(isProjectLocation) &&
            new Set(
                layout.projectLocations.map((p) => projectLayoutKey(p)),
              ).size === layout.projectLocations.length)) &&
        (layout.treeCollapsed === undefined ||
          (!!layout.treeCollapsed &&
            typeof layout.treeCollapsed === "object" &&
            !Array.isArray(layout.treeCollapsed) &&
            Object.values(layout.treeCollapsed).every((value) =>
              value === true
            ))) &&
        (layout.rightView === undefined ||
          (typeof layout.rightView === "string" &&
            layout.rightView.length <= 128));
    },
  });
}
