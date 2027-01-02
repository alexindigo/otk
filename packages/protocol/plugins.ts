// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";

export type PluginSource = "builtin" | "user";
export type PluginDataScope =
  | { kind: "global" }
  | { kind: "project"; projectKey: string }
  | { kind: "task"; taskID: string };
export type PluginStatus =
  | "ready"
  | "starting"
  | "degraded"
  | "failed"
  | "stopped";
export interface PluginsCapabilities {
  /** OTK-owned catalog and declarative controls, not a native adapter. */
  plugins: Record<string, never>;
}
export interface PluginControlDecl {
  id: string;
  kind: "toggle";
  slot: "composer.settings";
  after: "owner";
  icon: "baby";
  label: string;
  rootOnly: boolean;
  requiresSettlement: boolean;
}
export const pluginIconKeys = ["baby"] as const;
export interface PluginPanelDecl {
  id: string;
  title: string;
  description?: string;
  icon: string;
  styles?: string;
}
export interface PluginPanelSummary extends PluginPanelDecl {
  iconDataUri?: string;
}
export interface PluginToolDecl {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean;
}
export interface PluginSkillDecl {
  name: string;
  path: string;
}
export interface PluginSkillSummary extends PluginSkillDecl {
  description: string;
  files: string[];
}
export interface PluginSummary {
  source: PluginSource;
  pluginId: string;
  name: string;
  version?: string;
  description?: string;
  digest?: string;
  clientEntry?: string;
  panels?: PluginPanelSummary[];
  enabled: boolean;
  revision: number;
  paused: boolean;
  overridesBuiltin: boolean;
  approvalExpired: boolean;
  capabilities: { network: false; sendPrompt: boolean };
  controls: PluginControlDecl[];
  fileRenderers?: FileRendererDecl[];
  tools?: PluginToolDecl[];
  skills?: PluginSkillSummary[];
  status: PluginStatus;
  lastError?: string;
}
export interface PluginCatalogSnapshot {
  revision: number;
  userPluginsAllowed: boolean;
  userPluginsNotice?: string;
  plugins: PluginSummary[];
  fileRenderers?: Record<string, EffectiveFileRenderer>;
}
export interface FileRendererDecl {
  id: string;
  label: string;
  extensions: string[];
  supportsLineHighlight: boolean;
}
export interface EffectiveFileRenderer {
  source: PluginSource;
  pluginId: string;
  rendererId: string;
  label: string;
  supportsLineHighlight: boolean;
  maxRenderBytes: number;
}
export interface PluginControlState {
  source: PluginSource;
  pluginId: string;
  controlId: string;
  revision: number;
  on: boolean;
  visible: boolean;
  status: PluginStatus;
  lastPingAt?: number;
}
export type PluginsFrame =
  | ({ t: "plugins.snapshot" } & PluginCatalogSnapshot)
  | {
    t: "plugins.data";
    source: PluginSource;
    pluginId: string;
    scope: PluginDataScope;
    revision: number;
  }
  | {
    t: "plugins.controls";
    sessionID: string | null;
    catalogRevision: number;
    controls: PluginControlState[];
  };
export interface PluginPolicyReceipt {
  source: PluginSource;
  pluginId: string;
  enabled: boolean;
  revision: number;
}
export interface PluginControlReceipt {
  source: PluginSource;
  pluginId: string;
  controlId: string;
  sessionID: string;
  on: boolean;
  revision: number;
}
export interface PluginsRpcMethods {
  "plugins.panel.call": {
    params: {
      source: PluginSource;
      pluginId: string;
      method: string;
      params?: unknown;
    };
    result: { value: unknown; resultUnavailable?: true };
  };
  "plugins.list": {
    params: Record<string, never>;
    result: PluginCatalogSnapshot;
  };
  "plugins.setEnabled": {
    params: Omit<PluginPolicyReceipt, "revision">;
    result: PluginPolicyReceipt;
  };
  "plugins.control.set": {
    params: Omit<PluginControlReceipt, "revision"> & {
      expectedRevision?: number;
    };
    result: PluginControlReceipt;
  };
}
export interface PluginsRequestReceipts {
  "plugin-panel-call": { completed: true };
  "plugin-policy": PluginPolicyReceipt;
  "plugin-control": PluginControlReceipt;
}
export const pluginsRequestMetadata: Readonly<
  Record<keyof PluginsRpcMethods, RequestMetadata>
> = {
  "plugins.panel.call": {
    kind: "mutation",
    pending: "Running plugin action",
    presentation: "feature-owned",
    suppressLamp: true,
    privatePayload: true,
    noAutoReplay: true,
  },
  "plugins.list": { kind: "read", pending: "Loading plugins" },
  "plugins.setEnabled": {
    kind: "mutation",
    pending: "Saving plugin setting",
    presentation: "feature-owned",
    choiceCustody: true,
    suppressLamp: true,
  },
  "plugins.control.set": {
    kind: "mutation",
    pending: "Saving plugin control",
    presentation: "feature-owned",
    choiceCustody: true,
    suppressLamp: true,
  },
};
