// SPDX-License-Identifier: LGPL-3.0-only
import type { FormField } from "./forms.ts";
import type { RequestMetadata } from "./request-metadata.ts";

export type TargetScopeKind = "program" | "project" | "other";

export type TargetMode = "static" | "pool";

export interface TargetScope {
  kind: TargetScopeKind;
  id: string;
}

export type TargetRuntimeState =
  | "running"
  | "stopped"
  | "starting"
  | "stopping"
  | "error"
  | "unknown";

export interface TargetCapabilitiesView {
  lifecycle?: {
    start?: boolean;
    stop?: boolean;
  };
  snapshots?: {
    list?: boolean;
    create?: boolean;
    revert?: boolean;
    delete?: boolean;
  };
}

export interface TargetProviderDescriptor {
  readonly kind: string;
  readonly label: string;
  readonly description?: string;
  readonly modes: readonly TargetMode[];
  readonly fields: readonly FormField[];
  readonly supportedCapabilities: TargetCapabilitiesView;
}

export interface TargetPresetView {
  id: string;
  label: string;
  detail?: string;
  mode: TargetMode;
  config: Record<string, unknown>;
  capabilities: TargetCapabilitiesView;
}

export interface ComputeTargetSummary {
  id: string;
  label: string;
  provider: string;
  mode?: TargetMode;
  config: Record<string, unknown>;
  capabilities: TargetCapabilitiesView;
  revision: number;
  createdAt: number;
  updatedAt: number;
  state?: TargetRuntimeState;
  detail?: string;
}

export interface TargetScopeGrantEntry {
  scope: TargetScope;
  targetID: string;
  grantedAt: number;
}

export type TargetForkState = "creating" | "ready" | "destroying" | "failed";

export interface TargetForkSummary {
  id: string;
  poolID: string;
  provider: string;
  state: TargetForkState;
  ownerScope: TargetScope;
  label: string;
  ttlExpiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface TargetsSnapshot {
  revision: number;
  targets: ComputeTargetSummary[];
  grants: TargetScopeGrantEntry[];
  providers?: readonly TargetProviderDescriptor[];
  forks?: readonly TargetForkSummary[];
}

export interface TargetsFrame extends TargetsSnapshot {
  t: "targets";
}

export interface TargetUpsertInput {
  id: string;
  label: string;
  provider: string;
  mode?: TargetMode;
  config: Record<string, unknown>;
  capabilities?: TargetCapabilitiesView;
  createOnly?: boolean;
}

export interface TargetGrantInput {
  scope: TargetScope;
  targetID: string;
}

export interface TargetsRpcMethods {
  "targets.list": {
    params: Record<string, never>;
    result: TargetsSnapshot;
  };
  "targets.discover": {
    params: { provider: string };
    result: { provider: string; presets: TargetPresetView[] };
  };
  "targets.upsert": {
    params: TargetUpsertInput;
    result: { revision: number; target: ComputeTargetSummary };
  };
  "targets.remove": {
    params: { id: string };
    result: { revision: number };
  };
  "targets.grant": {
    params: TargetGrantInput;
    result: { revision: number };
  };
  "targets.revoke": {
    params: TargetGrantInput;
    result: { revision: number };
  };
  "targets.fork.destroy": {
    params: { id: string };
    result: { revision: number };
  };
}

export interface TargetsRequestReceipts {
  "targets-changed": true;
  "target-upserted": ComputeTargetSummary;
}

export const targetsRequestMetadata: Readonly<
  Record<keyof TargetsRpcMethods, RequestMetadata>
> = {
  "targets.list": { kind: "read", pending: "Loading compute targets" },
  "targets.discover": { kind: "read", pending: "Discovering compute targets" },
  "targets.upsert": { kind: "mutation", pending: "Saving compute target" },
  "targets.remove": { kind: "mutation", pending: "Removing compute target" },
  "targets.grant": { kind: "mutation", pending: "Granting target access" },
  "targets.revoke": { kind: "mutation", pending: "Revoking target access" },
  "targets.fork.destroy": {
    kind: "mutation",
    pending: "Destroying target fork",
  },
};
