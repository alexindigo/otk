// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ComputeTargetSummary,
  type FormAnswer,
  type FormField,
  type FormValue,
  OTHER_CONTAINER_PROGRAM,
  type ServerFrame,
  type TargetCapabilitiesView,
  type TargetForkState,
  type TargetGrantInput,
  type TargetMode,
  type TargetPresetView,
  type TargetProviderDescriptor,
  type TargetScope,
  type TargetsFrame,
  type TargetsSnapshot,
  type TargetUpsertInput,
} from "@otk/protocol";
import { metaList } from "./format.ts";
import { deriveForm, type FormDraft } from "./forms.ts";
import { createState, type StateFactory } from "./state.ts";
import { createWelcomeEpochWaiters } from "./welcome-waiters.ts";

type Receipt = { revision: number };

export type TargetCapabilityKey =
  | "lifecycle.start"
  | "lifecycle.stop"
  | "snapshots.list"
  | "snapshots.create"
  | "snapshots.revert"
  | "snapshots.delete";

export interface TargetCapabilitiesDraft {
  readonly lifecycleStart: boolean;
  readonly lifecycleStop: boolean;
  readonly snapshotsList: boolean;
  readonly snapshotsCreate: boolean;
  readonly snapshotsRevert: boolean;
  readonly snapshotsDelete: boolean;
}

export interface TargetScopeChoice {
  readonly scope: TargetScope;
  readonly key: string;
  readonly label: string;
}

export interface TargetFormDraft {
  readonly editingID?: string;
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly mode: TargetMode;
  readonly fieldDrafts: Readonly<Record<string, FormDraft>>;
  readonly capabilities: TargetCapabilitiesDraft;
  readonly attempted: boolean;
  readonly presetID: string;
  readonly custom: boolean;
}

export interface TargetGrantView extends TargetScopeChoice {
  readonly checked: boolean;
  readonly pending: boolean;
}

export interface TargetSummaryDetail {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

export interface TargetRowView {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly mode: TargetMode;
  readonly details: readonly TargetSummaryDetail[];
  readonly capabilitiesLabel: string;
  readonly summaryLine: string;
  readonly removing: boolean;
  readonly grants: readonly TargetGrantView[];
}

export interface TargetOptionView {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

export interface TargetCapabilityControlView {
  readonly key: TargetCapabilityKey;
  readonly label: string;
  readonly tooltip: string;
  readonly checked: boolean;
}

export interface TargetForkRowView {
  readonly id: string;
  readonly poolID: string;
  readonly poolLabel: string;
  readonly label: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly state: TargetForkState;
  readonly ownerLabel: string;
  readonly summaryLine: string;
  readonly ttlExpiresAt: number;
  readonly destroying: boolean;
}

export interface TargetSettingsView {
  readonly connected: boolean;
  readonly targets: readonly TargetRowView[];
  readonly forks: readonly TargetForkRowView[];
  readonly providers: readonly TargetProviderDescriptor[];
  readonly providerOptions: readonly TargetOptionView[];
  readonly activeProvider?: TargetProviderDescriptor;
  readonly modeOptions: readonly TargetOptionView[];
  readonly fields: readonly FormField[];
  readonly fieldValues: Readonly<FormAnswer>;
  readonly fieldIssues: Readonly<Record<string, string>>;
  readonly capabilityControls: readonly TargetCapabilityControlView[];
  readonly draft: TargetFormDraft;
  readonly saving: boolean;
  readonly discovering: boolean;
  readonly discoveryFailed: boolean;
  readonly presetOptions: readonly TargetOptionView[];
  readonly selectedPresetID: string;
  readonly selectedPresetDetail?: string;
  readonly showFields: boolean;
}

interface TargetDiscoveryState {
  readonly phase: "idle" | "loading" | "ready" | "failed";
  readonly presets: readonly TargetPresetView[];
}

interface TargetDiscoveryRequest {
  readonly provider: string;
  readonly epoch: number;
  readonly seq: number;
  readonly abort: AbortController;
}

const idleDiscovery: TargetDiscoveryState = { phase: "idle", presets: [] };

export interface TargetsPorts {
  factory?: StateFactory;
  connected(): boolean;
  scopes(): readonly TargetScopeChoice[];
  read?(): Promise<TargetsSnapshot>;
  discover?(
    provider: string,
    signal?: AbortSignal,
  ): Promise<{ provider: string; presets: readonly TargetPresetView[] }>;
  upsert?(input: TargetUpsertInput): Promise<Receipt>;
  remove?(input: { id: string }): Promise<Receipt>;
  grant?(input: TargetGrantInput): Promise<Receipt>;
  revoke?(input: TargetGrantInput): Promise<Receipt>;
  destroyFork?(input: { id: string }): Promise<Receipt>;
}

export interface Targets {
  readonly settings: TargetSettingsView | undefined;
  readonly loading: boolean;
  receive(frame: ServerFrame): void;
  refresh(): Promise<void>;
  editDraft(
    patch: Partial<Pick<TargetFormDraft, "id" | "label" | "mode">>,
  ): void;
  selectProvider(kind: string): void;
  selectPreset(id: string): void;
  customize(): void;
  refreshDiscovery(): void;
  setFieldText(key: string, text: string): void;
  setFieldValue(key: string, value?: FormValue): void;
  pickFieldChoice(key: string, value: string): void;
  setFieldCustomText(key: string, text: string): void;
  addFieldCustom(key: string): void;
  setCapability(key: TargetCapabilityKey, value: boolean): void;
  startEdit(id: string): void;
  cancelEdit(): void;
  save(): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  destroyFork(id: string): Promise<boolean>;
  setGrant(
    scope: TargetScope,
    targetID: string,
    granted: boolean,
  ): Promise<boolean>;
  stop(): void;
}

function defaultCapabilities(
  descriptor?: TargetProviderDescriptor,
): TargetCapabilitiesDraft {
  return {
    lifecycleStart: descriptor?.supportedCapabilities.lifecycle?.start === true,
    lifecycleStop: false,
    snapshotsList: false,
    snapshotsCreate: false,
    snapshotsRevert: false,
    snapshotsDelete: false,
  };
}

function defaultFieldDrafts(
  descriptor?: TargetProviderDescriptor,
): Record<string, FormDraft> {
  const out: Record<string, FormDraft> = {};
  for (const field of descriptor?.fields ?? []) {
    if (field.type !== "external" && field.default !== undefined) {
      out[field.key] = {
        value: Array.isArray(field.default)
          ? [...field.default]
          : field.default,
        ...(typeof field.default === "number"
          ? { text: String(field.default) }
          : {}),
      };
    } else {
      out[field.key] = {};
    }
  }
  return out;
}

export function emptyTargetDraft(
  descriptor?: TargetProviderDescriptor,
): TargetFormDraft {
  return {
    id: "",
    label: "",
    provider: descriptor?.kind ?? "",
    mode: descriptor?.modes[0] ?? "static",
    fieldDrafts: defaultFieldDrafts(descriptor),
    capabilities: defaultCapabilities(descriptor),
    attempted: false,
    presetID: "",
    custom: false,
  };
}

export function scopeKey(scope: TargetScope): string {
  return `${scope.kind}:${scope.id}`;
}

export function targetScopeChoices(
  programs: readonly { readonly id: string; readonly name: string }[],
): TargetScopeChoice[] {
  const other: TargetScope = { kind: "other", id: OTHER_CONTAINER_PROGRAM };
  return [
    { scope: other, key: scopeKey(other), label: "Other containers" },
    ...programs.map((program) => {
      const scope: TargetScope = { kind: "program", id: program.id };
      return {
        scope,
        key: scopeKey(scope),
        label: `Program: ${program.name}`,
      };
    }),
  ];
}

function summarizeCapabilities(target: ComputeTargetSummary): string {
  const labels: string[] = [];
  if (target.capabilities.lifecycle?.start) labels.push("start");
  if (target.capabilities.lifecycle?.stop) labels.push("stop");
  const snaps = target.capabilities.snapshots;
  const snapOps = [
    snaps?.list ? "list" : "",
    snaps?.create ? "create" : "",
    snaps?.revert ? "revert" : "",
    snaps?.delete ? "delete" : "",
  ].filter(Boolean);
  if (snapOps.length === 4) {
    labels.push("snapshots");
  } else if (snapOps.length > 0) {
    labels.push(`snapshots (${snapOps.join(", ")})`);
  }
  return labels.length ? labels.join(", ") : "exec, sync, pull";
}

function formatConfigValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => String(item).trim()).filter(Boolean);
    return parts.length ? parts.join(", ") : undefined;
  }
  return undefined;
}

function summarizeConfigDetails(
  target: ComputeTargetSummary,
  descriptor?: TargetProviderDescriptor,
): TargetSummaryDetail[] {
  const details: TargetSummaryDetail[] = [];
  if (descriptor) {
    for (const field of descriptor.fields) {
      const formatted = formatConfigValue(target.config[field.key]);
      if (formatted !== undefined) {
        details.push({
          key: field.key,
          label: field.title || field.key,
          value: formatted,
        });
      }
    }
    return details;
  }
  for (const [key, raw] of Object.entries(target.config)) {
    const formatted = formatConfigValue(raw);
    if (formatted !== undefined) {
      details.push({ key, label: key, value: formatted });
    }
  }
  return details;
}

function toFormValue(value: unknown): FormValue | undefined {
  if (
    typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return [...value];
  }
  return undefined;
}

function fieldDraftsFromConfig(
  descriptor: TargetProviderDescriptor | undefined,
  mode: TargetMode,
  config: Readonly<Record<string, unknown>>,
): Pick<TargetFormDraft, "mode" | "fieldDrafts"> {
  const fieldDrafts: Record<string, FormDraft> = {};
  const knownKeys = new Set<string>();
  for (const field of descriptor?.fields ?? []) {
    knownKeys.add(field.key);
    const raw = config[field.key];
    const value = toFormValue(raw);
    if (value !== undefined) {
      fieldDrafts[field.key] = {
        value,
        ...(typeof value === "number" ? { text: String(value) } : {}),
      };
    } else {
      fieldDrafts[field.key] = {};
    }
  }
  for (const [key, raw] of Object.entries(config)) {
    if (knownKeys.has(key)) continue;
    const value = toFormValue(raw);
    if (value !== undefined) {
      fieldDrafts[key] = {
        value,
        ...(typeof value === "number" ? { text: String(value) } : {}),
      };
    }
  }
  return { mode, fieldDrafts };
}

function capabilityDraftsFromConfig(
  capabilities: TargetCapabilitiesView,
): TargetCapabilitiesDraft {
  const lc = capabilities.lifecycle;
  const snaps = capabilities.snapshots;
  return {
    lifecycleStart: lc?.start === true,
    lifecycleStop: lc?.stop === true,
    snapshotsList: snaps?.list === true,
    snapshotsCreate: snaps?.create === true,
    snapshotsRevert: snaps?.revert === true,
    snapshotsDelete: snaps?.delete === true,
  };
}

export function draftFromTarget(
  target: ComputeTargetSummary,
  descriptor?: TargetProviderDescriptor,
): TargetFormDraft {
  return {
    editingID: target.id,
    id: target.id,
    label: target.label,
    provider: target.provider,
    ...fieldDraftsFromConfig(
      descriptor,
      target.mode === "pool" ? "pool" : "static",
      target.config,
    ),
    capabilities: capabilityDraftsFromConfig(target.capabilities),
    attempted: false,
    presetID: "",
    custom: false,
  };
}

function applyPreset(
  descriptor: TargetProviderDescriptor,
  preset: TargetPresetView,
): TargetFormDraft {
  return {
    id: preset.id,
    label: preset.label,
    provider: descriptor.kind,
    ...fieldDraftsFromConfig(descriptor, preset.mode, preset.config),
    capabilities: capabilityDraftsFromConfig(preset.capabilities),
    attempted: false,
    presetID: preset.id,
    custom: false,
  };
}

function nonEmptyConfigString(
  config: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = config[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function configInteger(
  config: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = config[key];
  if (value === undefined || value === null || value === "") return undefined;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isInteger(num) ? num : undefined;
}

function managementEndpointNamespace(
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const managementHost = nonEmptyConfigString(config, "managementHost");
  if (managementHost) {
    const port = configInteger(config, "managementPort") ?? 22;
    return `ssh:${managementHost.toLowerCase()}:${port}`;
  }
  const apiUrl = nonEmptyConfigString(config, "apiUrl");
  if (apiUrl) {
    return `api:${apiUrl.replace(/\/+$/, "").toLowerCase()}`;
  }
  return undefined;
}

function hypervisorNamespace(
  config: Readonly<Record<string, unknown>>,
): string {
  const host = nonEmptyConfigString(config, "hypervisorHost");
  if (!host) return "local";
  const port = configInteger(config, "hypervisorPort") ?? 22;
  const user = nonEmptyConfigString(config, "hypervisorSshUser") ?? "";
  return `remote:${host.toLowerCase()}:${port}:${user}`;
}

/** Derive a provider-agnostic canonical resource identity for deduplicating presets against configured targets. */
export function targetPresetResourceKey(
  provider: string,
  mode: TargetMode,
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const kind = provider.trim();
  if (!kind) return undefined;
  const node = nonEmptyConfigString(config, "node");
  const mgmt = managementEndpointNamespace(config);
  const mgmtPart = mgmt ? `mgmt=${mgmt}:` : "";
  if (mode === "static") {
    const serial = nonEmptyConfigString(config, "serial");
    if (serial) {
      const host = nonEmptyConfigString(config, "adbHost") ?? "127.0.0.1";
      const port = configInteger(config, "adbPort") ?? 5037;
      return `${kind}:static:server=${host.toLowerCase()}:${port}:serial=${serial}`;
    }
    const ctid = configInteger(config, "ctid");
    if (node && ctid !== undefined) {
      return `${kind}:static:${mgmtPart}node=${node.toLowerCase()}:ctid=${ctid}`;
    }
    const domain = nonEmptyConfigString(config, "domain");
    if (domain) {
      const hv = hypervisorNamespace(config);
      const uri = (nonEmptyConfigString(config, "uri") ?? "").toLowerCase();
      return `${kind}:static:hv=${hv}:uri=${uri}:domain=${domain}`;
    }
    const host = nonEmptyConfigString(config, "host");
    if (host) {
      const port = configInteger(config, "port") ?? 22;
      return `${kind}:static:host=${host.toLowerCase()}:port=${port}`;
    }
    return undefined;
  }
  const templateCtid = configInteger(config, "templateCtid");
  if (node && templateCtid !== undefined) {
    return `${kind}:pool:${mgmtPart}node=${node.toLowerCase()}:templateCtid=${templateCtid}`;
  }
  const baseDomain = nonEmptyConfigString(config, "baseDomain");
  if (baseDomain) {
    const hv = hypervisorNamespace(config);
    const uri = (nonEmptyConfigString(config, "uri") ?? "").toLowerCase();
    return `${kind}:pool:hv=${hv}:uri=${uri}:baseDomain=${baseDomain}`;
  }
  const host = nonEmptyConfigString(config, "host");
  if (host) {
    const port = configInteger(config, "port") ?? 22;
    return `${kind}:pool:host=${host.toLowerCase()}:port=${port}`;
  }
  return undefined;
}

function availablePresets(
  discovery: TargetDiscoveryState,
  targets: readonly ComputeTargetSummary[],
  provider: string,
): readonly TargetPresetView[] {
  const existingIDs = new Set(targets.map((target) => target.id));
  const existingKeys = new Set<string>();
  for (const target of targets) {
    const key = targetPresetResourceKey(
      target.provider,
      target.mode === "pool" ? "pool" : "static",
      target.config,
    );
    if (key) existingKeys.add(key);
  }
  return discovery.presets.filter((preset) => {
    if (existingIDs.has(preset.id)) return false;
    const key = targetPresetResourceKey(provider, preset.mode, preset.config);
    if (key && existingKeys.has(key)) return false;
    return true;
  });
}

function showsManualFields(
  draft: TargetFormDraft,
  discovering: boolean,
  presets: readonly TargetPresetView[],
): boolean {
  return Boolean(draft.editingID) || draft.custom ||
    (!discovering && presets.length === 0);
}

function buildCapabilityControls(
  capabilities: TargetCapabilitiesDraft,
  descriptor?: TargetProviderDescriptor,
): TargetCapabilityControlView[] {
  const supported = descriptor?.supportedCapabilities;
  if (!supported) return [];
  const controls: TargetCapabilityControlView[] = [];
  if (supported.lifecycle?.start) {
    controls.push({
      key: "lifecycle.start",
      label: "Allow start",
      tooltip: "Allow granted containers to start this target.",
      checked: capabilities.lifecycleStart,
    });
  }
  if (supported.lifecycle?.stop) {
    controls.push({
      key: "lifecycle.stop",
      label: "Allow stop",
      tooltip: "Allow granted containers to stop this target.",
      checked: capabilities.lifecycleStop,
    });
  }
  if (supported.snapshots?.list) {
    controls.push({
      key: "snapshots.list",
      label: "Allow snapshot list",
      tooltip: "Allow granted containers to list snapshots on this target.",
      checked: capabilities.snapshotsList,
    });
  }
  if (supported.snapshots?.create) {
    controls.push({
      key: "snapshots.create",
      label: "Allow snapshot create",
      tooltip: "Allow granted containers to create snapshots on this target.",
      checked: capabilities.snapshotsCreate,
    });
  }
  if (supported.snapshots?.revert) {
    controls.push({
      key: "snapshots.revert",
      label: "Allow snapshot revert",
      tooltip: "Allow granted containers to revert snapshots on this target.",
      checked: capabilities.snapshotsRevert,
    });
  }
  if (supported.snapshots?.delete) {
    controls.push({
      key: "snapshots.delete",
      label: "Allow snapshot delete",
      tooltip: "Allow granted containers to delete snapshots on this target.",
      checked: capabilities.snapshotsDelete,
    });
  }
  return controls;
}

const KEEP_EXISTING_SECRET_PLACEHOLDER = "Leave blank to keep existing value";

/** Adjust provider fields for edit mode so redacted secret fields stay optional unless replaced. */
export function effectiveTargetFields(
  descriptor: TargetProviderDescriptor | undefined,
  editing: boolean,
): readonly FormField[] {
  const fields = descriptor?.fields ?? [];
  if (!editing) return fields;
  return fields.map((field) => {
    if (field.type === "external" || !field.secret) return field;
    if (field.type === "string") {
      return {
        ...field,
        required: false,
        placeholder: KEEP_EXISTING_SECRET_PLACEHOLDER,
      };
    }
    return { ...field, required: false };
  });
}

/** Treat blank secret field drafts on edit as omitted so kept secrets pass validation. */
export function effectiveTargetFieldDrafts(
  fields: readonly FormField[],
  fieldDrafts: Readonly<Record<string, FormDraft>>,
  editing: boolean,
): Readonly<Record<string, FormDraft>> {
  if (!editing) return fieldDrafts;
  let changed = false;
  const out: Record<string, FormDraft> = { ...fieldDrafts };
  for (const field of fields) {
    if (field.type === "external" || !field.secret) continue;
    const entry = fieldDrafts[field.key];
    if (entry && typeof entry.value === "string" && !entry.value.trim()) {
      out[field.key] = { ...entry, value: undefined };
      changed = true;
    }
  }
  return changed ? out : fieldDrafts;
}

function deriveFieldProjection(
  draft: TargetFormDraft,
  descriptor?: TargetProviderDescriptor,
) {
  const editing = Boolean(draft.editingID);
  const fields = effectiveTargetFields(descriptor, editing);
  const drafts = effectiveTargetFieldDrafts(fields, draft.fieldDrafts, editing);
  const derived = deriveForm(fields, drafts, { mode: draft.mode });
  const issues: Record<string, string> = { ...derived.issues };
  for (const field of derived.active) {
    if (field.type === "string" && field.required) {
      const value = derived.answer[field.key];
      if (typeof value === "string" && !value.trim()) {
        issues[field.key] = "An answer is required.";
      }
    }
  }
  return { ...derived, issues };
}

export function buildUpsertInput(
  draft: TargetFormDraft,
  descriptor?: TargetProviderDescriptor,
): TargetUpsertInput {
  const id = (draft.editingID ?? draft.id).trim();
  const label = draft.label.trim();
  const provider = draft.provider.trim();
  const config: Record<string, unknown> = {};

  if (descriptor) {
    const derived = deriveFieldProjection(draft, descriptor);
    for (const field of derived.active) {
      if (field.type === "external") continue;
      const value = derived.answer[field.key];
      if (value === undefined) continue;
      if (field.type === "string" && typeof value === "string") {
        const trimmed = value.trim();
        if (
          !trimmed &&
          (!field.required || (Boolean(draft.editingID) && field.secret))
        ) continue;
        config[field.key] = trimmed;
      } else {
        config[field.key] = Array.isArray(value) ? [...value] : value;
      }
    }
  } else {
    for (const [key, entry] of Object.entries(draft.fieldDrafts)) {
      if (entry.value === undefined) continue;
      if (typeof entry.value === "string") {
        const trimmed = entry.value.trim();
        if (!trimmed) continue;
        config[key] = trimmed;
      } else {
        config[key] = Array.isArray(entry.value)
          ? [...entry.value]
          : entry.value;
      }
    }
  }

  const supported = descriptor?.supportedCapabilities;
  const capabilities: TargetCapabilitiesView = {};
  const includeStart = !supported || supported.lifecycle?.start === true;
  const includeStop = !supported || supported.lifecycle?.stop === true;
  if (includeStart || includeStop) {
    capabilities.lifecycle = {
      ...(includeStart ? { start: draft.capabilities.lifecycleStart } : {}),
      ...(includeStop ? { stop: draft.capabilities.lifecycleStop } : {}),
    };
  }
  const includeSnapList = !supported || supported.snapshots?.list === true;
  const includeSnapCreate = !supported || supported.snapshots?.create === true;
  const includeSnapRevert = !supported || supported.snapshots?.revert === true;
  const includeSnapDelete = !supported || supported.snapshots?.delete === true;
  if (
    includeSnapList || includeSnapCreate || includeSnapRevert ||
    includeSnapDelete
  ) {
    capabilities.snapshots = {
      ...(includeSnapList ? { list: draft.capabilities.snapshotsList } : {}),
      ...(includeSnapCreate
        ? { create: draft.capabilities.snapshotsCreate }
        : {}),
      ...(includeSnapRevert
        ? { revert: draft.capabilities.snapshotsRevert }
        : {}),
      ...(includeSnapDelete
        ? { delete: draft.capabilities.snapshotsDelete }
        : {}),
    };
  }

  return {
    id,
    label,
    provider,
    mode: draft.mode,
    config,
    capabilities,
    ...(!draft.editingID && !draft.custom && draft.presetID
      ? { createOnly: true }
      : {}),
  };
}

function modeOptionsFor(
  descriptor?: TargetProviderDescriptor,
): TargetOptionView[] {
  return (descriptor?.modes ?? []).map((mode) => ({
    value: mode,
    label: mode === "pool" ? "Ephemeral pool" : "Static target",
  }));
}

/** One per serving OTK. Owns live compute target state, grants, and generic form draft. */
export function createTargets(ports: TargetsPorts): Targets {
  const { state, update, subscribe } = (ports.factory ?? createState)({
    frame: undefined as TargetsFrame | undefined,
    changes: {} as Record<string, boolean | undefined>,
    draft: emptyTargetDraft(),
    loading: false,
    discovery: {} as Record<string, TargetDiscoveryState | undefined>,
  });
  const waiters = createWelcomeEpochWaiters();
  let discoveryEnabled = false;
  let discoverySeq = 0;
  let discoveryRequest: TargetDiscoveryRequest | undefined;

  function providersList(): readonly TargetProviderDescriptor[] {
    return state.frame?.providers ?? [];
  }

  function findProvider(
    kind: string | undefined,
    list: readonly TargetProviderDescriptor[] = providersList(),
  ): TargetProviderDescriptor | undefined {
    if (!kind) return undefined;
    return list.find((item) => item.kind === kind);
  }

  function abortDiscovery(): TargetDiscoveryRequest | undefined {
    const request = discoveryRequest;
    discoveryRequest = undefined;
    request?.abort.abort();
    return request;
  }

  function cancelDiscovery(): void {
    const request = abortDiscovery();
    if (request) {
      update(function clearCancelledDiscovery(draft) {
        delete draft.discovery[request.provider];
      });
    }
  }

  function discoveryIsCurrent(request: TargetDiscoveryRequest): boolean {
    return discoveryRequest?.seq === request.seq &&
      waiters.epoch() === request.epoch &&
      state.draft.provider === request.provider;
  }

  function suggestPreset(draft: typeof state): void {
    const form = draft.draft;
    if (
      form.editingID || form.custom ||
      Object.values(form.fieldDrafts).some((field) => field.touched)
    ) return;
    const provider = findProvider(form.provider, draft.frame?.providers ?? []);
    if (!provider) return;
    const discovery = draft.discovery[provider.kind] ?? idleDiscovery;
    const presets = availablePresets(
      discovery,
      draft.frame?.targets ?? [],
      provider.kind,
    );
    if (form.presetID) {
      if (discovery.phase !== "ready") return;
      if (presets.some((preset) => preset.id === form.presetID)) return;
      draft.draft = presets[0]
        ? applyPreset(provider, presets[0])
        : emptyTargetDraft(provider);
      return;
    }
    if (form.id || form.label) return;
    const first = presets[0];
    if (first) draft.draft = applyPreset(provider, first);
  }

  function publishDiscovery(
    request: TargetDiscoveryRequest,
    discovery: TargetDiscoveryState,
  ): void {
    if (!discoveryIsCurrent(request)) return;
    discoveryRequest = undefined;
    update(function publishPresets(draft) {
      if (draft.draft.provider !== request.provider || draft.draft.editingID) {
        return;
      }
      draft.discovery[request.provider] = discovery;
      suggestPreset(draft);
    });
  }

  async function discoverTargets(
    discover: NonNullable<TargetsPorts["discover"]>,
    request: TargetDiscoveryRequest,
  ): Promise<void> {
    const kind = request.provider;
    try {
      const result = await discover(kind, request.abort.signal);
      publishDiscovery(
        request,
        result.provider === kind
          ? { phase: "ready", presets: result.presets }
          : { phase: "failed", presets: [] },
      );
    } catch {
      publishDiscovery(request, { phase: "failed", presets: [] });
    }
  }

  function reconcileDiscovery(): void {
    const kind = state.draft.provider;
    const active = discoveryEnabled && ports.connected() &&
      !state.draft.editingID && Boolean(findProvider(kind));
    if (discoveryRequest) {
      if (!active || discoveryRequest.provider !== kind) cancelDiscovery();
      return;
    }
    if (!active || !ports.discover || state.discovery[kind]) return;
    const request: TargetDiscoveryRequest = {
      provider: kind,
      epoch: waiters.epoch(),
      seq: ++discoverySeq,
      abort: new AbortController(),
    };
    discoveryRequest = request;
    update(function markDiscovering(draft) {
      draft.discovery[kind] = { phase: "loading", presets: [] };
    });
    void discoverTargets(ports.discover, request);
  }

  function refreshDiscovery(): void {
    discoveryEnabled = true;
    if (discoveryRequest?.provider === state.draft.provider) return;
    update(function invalidateDiscovery(draft) {
      delete draft.discovery[draft.draft.provider];
    });
  }

  function receive(frame: ServerFrame): void {
    if (frame.t === "welcome") {
      waiters.onWelcome();
      abortDiscovery();
      update(function reset(draft) {
        delete draft.frame;
        draft.discovery = {};
        if (draft.draft.presetID && !draft.draft.custom) {
          draft.draft = emptyTargetDraft();
        }
      });
      return;
    }
    if (
      frame.t !== "targets" || frame.revision <= (state.frame?.revision ?? 0)
    ) return;
    update(function publish(draft) {
      draft.frame = frame;
      const providers = frame.providers ?? [];
      if (!draft.draft.editingID && providers.length > 0) {
        const hasCurrent = providers.some((p) =>
          p.kind === draft.draft.provider
        );
        if (!draft.draft.provider || !hasCurrent) {
          const next = emptyTargetDraft(providers[0]);
          draft.draft = {
            ...next,
            id: draft.draft.presetID && !draft.draft.custom
              ? ""
              : draft.draft.id,
            label: draft.draft.presetID && !draft.draft.custom
              ? ""
              : draft.draft.label,
          };
        }
      }
      suggestPreset(draft);
    });
    waiters.notify(frame.revision);
  }

  async function refresh(): Promise<void> {
    if (!ports.connected() || !ports.read || state.loading) return;
    update(function loading(draft) {
      draft.loading = true;
    });
    try {
      const snapshot = await ports.read();
      receive({ t: "targets", ...snapshot });
    } finally {
      update(function settled(draft) {
        draft.loading = false;
      });
    }
  }

  async function mutate<T>(
    key: string,
    optimistic: boolean,
    effect: ((input: T) => Promise<Receipt>) | undefined,
    input: T,
  ): Promise<boolean> {
    if (!effect || !ports.connected() || state.changes[key] !== undefined) {
      return false;
    }
    update(function admit(draft) {
      draft.changes[key] = optimistic;
    });
    const startedEpoch = waiters.epoch();
    try {
      const { revision } = await effect(input);
      await waiters.wait(startedEpoch, revision, state.frame?.revision ?? 0);
      return true;
    } finally {
      update(function settle(draft) {
        delete draft.changes[key];
      });
    }
  }

  function editDraft(
    patch: Partial<Pick<TargetFormDraft, "id" | "label" | "mode">>,
  ): void {
    update(function edit(draft) {
      draft.draft = { ...draft.draft, ...patch };
    });
  }

  function selectProvider(kind: string): void {
    if (state.draft.editingID) return;
    const descriptor = findProvider(kind);
    if (!descriptor) return;
    discoveryEnabled = true;
    if (state.draft.provider === kind) {
      reconcileDiscovery();
      return;
    }
    update(function chooseProvider(draft) {
      const next = emptyTargetDraft(descriptor);
      const preserveInput = !draft.draft.presetID || draft.draft.custom;
      draft.draft = {
        ...next,
        id: preserveInput ? draft.draft.id : "",
        label: preserveInput ? draft.draft.label : "",
        custom: draft.draft.custom,
      };
      suggestPreset(draft);
    });
  }

  function selectPreset(id: string): void {
    if (state.draft.editingID) return;
    const provider = findProvider(state.draft.provider);
    if (!provider) return;
    const preset = availablePresets(
      state.discovery[provider.kind] ?? idleDiscovery,
      state.frame?.targets ?? [],
      provider.kind,
    ).find((item) => item.id === id);
    if (!preset) return;
    update(function usePreset(draft) {
      draft.draft = applyPreset(provider, preset);
    });
  }

  function customize(): void {
    if (state.draft.editingID) return;
    update(function showManualDraft(draft) {
      draft.draft = { ...draft.draft, custom: true };
    });
  }

  function editField(
    key: string,
    change: (fieldDraft: FormDraft, field: FormField) => void,
  ): void {
    const descriptor = findProvider(state.draft.provider);
    const field = descriptor?.fields.find((item) => item.key === key);
    if (!field) return;
    update(function updateField(draft) {
      const existing = draft.draft.fieldDrafts[key] ?? {};
      const nextEntry: FormDraft = {
        ...existing,
        ...(Array.isArray(existing.value)
          ? { value: [...existing.value] }
          : {}),
      };
      change(nextEntry, field);
      nextEntry.touched = true;
      draft.draft = {
        ...draft.draft,
        fieldDrafts: {
          ...draft.draft.fieldDrafts,
          [key]: nextEntry,
        },
      };
    });
  }

  function setFieldText(key: string, text: string): void {
    editField(key, (entry, field) => {
      if (field.type === "number" || field.type === "integer") {
        entry.text = text;
        delete entry.value;
      } else {
        entry.value = text;
        if (field.type === "string" && field.options && field.custom) {
          entry.customValue = text;
        }
      }
    });
  }

  function setFieldValue(key: string, value?: FormValue): void {
    editField(key, (entry) => {
      entry.value = Array.isArray(value) ? [...value] : value;
      delete entry.text;
    });
  }

  function pickFieldChoice(key: string, value: string): void {
    editField(key, (entry, field) => {
      if (field.type === "multiselect") {
        const values = Array.isArray(entry.value) ? entry.value : [];
        entry.value = values.includes(value)
          ? values.filter((item) => item !== value)
          : [...values, value];
      } else if (field.type === "string") {
        entry.value = value;
      }
    });
  }

  function setFieldCustomText(key: string, text: string): void {
    editField(key, (entry) => {
      entry.custom = text;
    });
  }

  function addFieldCustom(key: string): void {
    editField(key, (entry, field) => {
      if (field.type !== "multiselect" || !field.custom || !entry.custom) {
        return;
      }
      const values = Array.isArray(entry.value) ? entry.value : [];
      entry.value = values.includes(entry.custom)
        ? [...values]
        : [...values, entry.custom];
      entry.custom = "";
    });
  }

  function setCapability(key: TargetCapabilityKey, value: boolean): void {
    update(function updateCapability(draft) {
      const caps = draft.draft.capabilities;
      draft.draft = {
        ...draft.draft,
        capabilities: {
          ...caps,
          ...(key === "lifecycle.start" ? { lifecycleStart: value } : {}),
          ...(key === "lifecycle.stop" ? { lifecycleStop: value } : {}),
          ...(key === "snapshots.list" ? { snapshotsList: value } : {}),
          ...(key === "snapshots.create" ? { snapshotsCreate: value } : {}),
          ...(key === "snapshots.revert" ? { snapshotsRevert: value } : {}),
          ...(key === "snapshots.delete" ? { snapshotsDelete: value } : {}),
        },
      };
    });
  }

  function startEdit(id: string): void {
    const existing = state.frame?.targets.find((item) => item.id === id);
    if (!existing) return;
    const descriptor = findProvider(existing.provider);
    update(function beginEdit(draft) {
      draft.draft = draftFromTarget(existing, descriptor);
    });
  }

  function resetDraft(provider = providersList()[0]): void {
    update(function reset(draft) {
      draft.draft = emptyTargetDraft(provider);
      suggestPreset(draft);
    });
  }

  function cancelEdit(): void {
    resetDraft();
  }

  async function save(): Promise<boolean> {
    update(function markAttempted(draft) {
      draft.draft = { ...draft.draft, attempted: true };
    });
    const descriptor = findProvider(state.draft.provider);
    const derived = deriveFieldProjection(state.draft, descriptor);
    const input = buildUpsertInput(state.draft, descriptor);
    const discovery = state.discovery[state.draft.provider] ?? idleDiscovery;
    const presets = availablePresets(
      discovery,
      state.frame?.targets ?? [],
      state.draft.provider,
    );
    if (
      !input.id || !input.label || !input.provider ||
      Object.keys(derived.issues).length > 0
    ) {
      if (
        !showsManualFields(state.draft, discovery.phase === "loading", presets)
      ) {
        customize();
      }
      return false;
    }
    const ok = await mutate("save", true, ports.upsert, input);
    if (ok) resetDraft(input.createOnly ? descriptor : undefined);
    return ok;
  }

  async function remove(id: string): Promise<boolean> {
    const ok = await mutate(`remove:${id}`, true, ports.remove, { id });
    if (ok && state.draft.editingID === id) cancelEdit();
    return ok;
  }

  function destroyFork(id: string): Promise<boolean> {
    return mutate(`destroy-fork:${id}`, true, ports.destroyFork, { id });
  }

  function setGrant(
    scope: TargetScope,
    targetID: string,
    granted: boolean,
  ): Promise<boolean> {
    const key = `grant:${scopeKey(scope)}:${targetID}`;
    const effect = granted ? ports.grant : ports.revoke;
    return mutate(key, granted, effect, { scope, targetID });
  }

  function settings(): TargetSettingsView | undefined {
    const frame = state.frame;
    if (!frame) return undefined;
    const providers = frame.providers ?? [];
    const providerMap = new Map(providers.map((p) => [p.kind, p]));
    const activeProvider = providerMap.get(state.draft.provider);
    const discovery = state.discovery[state.draft.provider] ?? idleDiscovery;
    const presets = availablePresets(
      discovery,
      frame.targets,
      state.draft.provider,
    );
    const selectedPreset = presets.find((p) => p.id === state.draft.presetID);
    const discovering = discovery.phase === "loading";
    const derived = deriveFieldProjection(state.draft, activeProvider);
    const scopes = ports.scopes();
    const scopeLabels = new Map(
      scopes.map((choice) => [choice.key, choice.label]),
    );
    const targetLabels = new Map(
      frame.targets.map((target) => [target.id, target.label]),
    );
    const grantedSet = new Set(
      frame.grants.map((g) => `${scopeKey(g.scope)}:${g.targetID}`),
    );
    return {
      connected: ports.connected(),
      saving: state.changes.save === true,
      discovering,
      discoveryFailed: discovery.phase === "failed",
      presetOptions: presets.map((preset) => ({
        value: preset.id,
        label: preset.label,
        detail: preset.detail,
      })),
      selectedPresetID: selectedPreset ? selectedPreset.id : "",
      ...(selectedPreset?.detail
        ? { selectedPresetDetail: selectedPreset.detail }
        : {}),
      showFields: showsManualFields(state.draft, discovering, presets),
      providers,
      providerOptions: providers.map((provider) => ({
        value: provider.kind,
        label: provider.label,
        ...(provider.description ? { detail: provider.description } : {}),
      })),
      activeProvider,
      modeOptions: modeOptionsFor(activeProvider),
      fields: derived.visible,
      fieldValues: derived.answer,
      fieldIssues: derived.issues,
      capabilityControls: buildCapabilityControls(
        state.draft.capabilities,
        activeProvider,
      ),
      draft: state.draft,
      forks: (frame.forks ?? []).map(function forkRow(fork) {
        const descriptor = providerMap.get(fork.provider);
        const providerLabel = descriptor?.label ?? fork.provider;
        const poolLabel = targetLabels.get(fork.poolID) ?? fork.poolID;
        const ownerKey = scopeKey(fork.ownerScope);
        const ownerLabel = scopeLabels.get(ownerKey) ?? ownerKey;
        return {
          id: fork.id,
          poolID: fork.poolID,
          poolLabel,
          label: fork.label,
          provider: fork.provider,
          providerLabel,
          state: fork.state,
          ownerLabel,
          summaryLine: metaList([
            poolLabel,
            providerLabel,
            ownerLabel,
            fork.state,
          ]),
          ttlExpiresAt: fork.ttlExpiresAt,
          destroying: fork.state === "destroying" ||
            state.changes[`destroy-fork:${fork.id}`] === true,
        };
      }),
      targets: frame.targets.map(function row(target) {
        const descriptor = providerMap.get(target.provider);
        const providerLabel = descriptor?.label ?? target.provider;
        const mode: TargetMode = target.mode === "pool" ? "pool" : "static";
        const details = summarizeConfigDetails(target, descriptor);
        const capabilitiesLabel = summarizeCapabilities(target);
        return {
          id: target.id,
          label: target.label,
          provider: target.provider,
          providerLabel,
          mode,
          details,
          capabilitiesLabel,
          summaryLine: metaList([
            providerLabel,
            mode === "pool" && "pool",
            ...details.map((detail) => `${detail.label}: ${detail.value}`),
            capabilitiesLabel,
          ]),
          removing: state.changes[`remove:${target.id}`] === true,
          grants: scopes.map(function grantView(choice) {
            const k = `grant:${choice.key}:${target.id}`;
            const pending = state.changes[k];
            return {
              ...choice,
              checked: pending ?? grantedSet.has(`${choice.key}:${target.id}`),
              pending: pending !== undefined,
            };
          }),
        };
      }),
    };
  }

  function stop(): void {
    discoveryEnabled = false;
    unsubscribeDiscovery();
    cancelDiscovery();
    waiters.stop();
  }

  const unsubscribeDiscovery = subscribe(reconcileDiscovery);
  return {
    get settings() {
      return settings();
    },
    get loading() {
      return state.loading;
    },
    receive,
    refresh,
    editDraft,
    selectProvider,
    selectPreset,
    customize,
    refreshDiscovery,
    setFieldText,
    setFieldValue,
    pickFieldChoice,
    setFieldCustomText,
    addFieldCustom,
    setCapability,
    startEdit,
    cancelEdit,
    save,
    remove,
    destroyFork,
    setGrant,
    stop,
  };
}
