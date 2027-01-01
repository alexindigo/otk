// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  type ComputeTargetSummary,
  type FormField,
  OperationFailure,
  type ServerFrame,
  type TargetCapabilitiesView,
  type TargetForkSummary,
  type TargetGrantInput,
  type TargetMode,
  type TargetPresetView,
  type TargetProviderDescriptor as ProtocolTargetProviderDescriptor,
  type TargetScope,
  type TargetsFrame,
  type TargetsSnapshot,
  type TargetUpsertInput,
} from "@otk/protocol";
import type {
  ComputeTargetsStore,
  StoredComputeTarget,
  StoredTargetFork,
  StoreWrite,
} from "@otk/store";
import {
  type TargetCapabilities,
  TargetError,
  type TargetPoolCapability,
  type TargetPreset,
  type TargetProvider,
  type TargetProviderDescriptor,
  type TargetProviderField,
  type TargetRecord,
  validateTargetForkOverrides,
} from "@otk/target-contract";
import {
  localResultExecution,
  localWrite,
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
import type { FrameSource } from "../ws/connections.ts";
import { object, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";

/** Static/pool target ID pattern; reserves `f-` exclusively for server-generated forks. */
export const TARGET_ID_PATTERN = /^(?!f-)[a-z0-9][a-z0-9._-]{0,63}$/;
/** Server-generated ephemeral fork ID pattern (`f-<hex>`), disjoint from `TARGET_ID_PATTERN`. */
export const FORK_ID_PATTERN = /^f-[a-f0-9]{8,32}$/;

export const DEFAULT_POOL_MAX_INSTANCES = 4;
export const DEFAULT_POOL_DEFAULT_TTL_HOURS = 2;
export const DEFAULT_POOL_MAX_TTL_HOURS = 24;

export function generateForkID(): string {
  return `f-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

export function isForkID(id: string): boolean {
  return FORK_ID_PATTERN.test(id);
}

export function validateTargetID(id: string): string {
  const trimmed = id.trim();
  if (!TARGET_ID_PATTERN.test(trimmed)) {
    throw new HarnessError(
      "params",
      "Target ID must match ^[a-z0-9][a-z0-9._-]{0,63}$ and cannot start with reserved prefix f-",
    );
  }
  return trimmed;
}

export function validateForkID(id: string): string {
  const trimmed = id.trim();
  if (!FORK_ID_PATTERN.test(trimmed)) {
    throw new HarnessError(
      "params",
      "Fork ID must match ^f-[a-f0-9]{8,32}$",
    );
  }
  return trimmed;
}

export function validateTargetScope(value: unknown): TargetScope {
  const p = object(value);
  if (p.kind !== "program" && p.kind !== "project" && p.kind !== "other") {
    throw new HarnessError("params", "Expected a valid target scope kind");
  }
  const id = text(p, "id");
  if (!id) {
    throw new HarnessError("params", "Expected a non-empty target scope ID");
  }
  return { kind: p.kind, id };
}

function optionalBool(
  record: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HarnessError(
      "params",
      `Capability flag ${field} must be boolean`,
    );
  }
  return value;
}

export function validateTargetCapabilities(
  value: unknown,
): TargetCapabilitiesView {
  if (value === undefined) return {};
  const raw = object(value);
  const out: TargetCapabilitiesView = {};
  if (raw.lifecycle !== undefined) {
    const lc = object(raw.lifecycle);
    const start = optionalBool(lc, "start");
    const stop = optionalBool(lc, "stop");
    if (start !== undefined || stop !== undefined) {
      out.lifecycle = {
        ...(start !== undefined ? { start } : {}),
        ...(stop !== undefined ? { stop } : {}),
      };
    }
  }
  if (raw.snapshots !== undefined) {
    const snap = object(raw.snapshots);
    const list = optionalBool(snap, "list");
    const create = optionalBool(snap, "create");
    const revert = optionalBool(snap, "revert");
    const del = optionalBool(snap, "delete");
    if (
      list !== undefined || create !== undefined || revert !== undefined ||
      del !== undefined
    ) {
      out.snapshots = {
        ...(list !== undefined ? { list } : {}),
        ...(create !== undefined ? { create } : {}),
        ...(revert !== undefined ? { revert } : {}),
        ...(del !== undefined ? { delete: del } : {}),
      };
    }
  }
  return out;
}

/** Intersect operator-supplied capabilities with what `provider` actually implements. */
export function intersectProviderCapabilities(
  requested: TargetCapabilitiesView | undefined,
  provider: TargetProvider,
  advertised?: TargetCapabilitiesView,
): TargetCapabilitiesView {
  const out: TargetCapabilitiesView = {};
  if (requested?.lifecycle) {
    const start = requested.lifecycle.start === true &&
      (!advertised || advertised.lifecycle?.start === true) &&
      typeof provider.start === "function";
    const stop = requested.lifecycle.stop === true &&
      (!advertised || advertised.lifecycle?.stop === true) &&
      typeof provider.stop === "function";
    if (start || stop) {
      out.lifecycle = {
        ...(start ? { start: true } : {}),
        ...(stop ? { stop: true } : {}),
      };
    }
  }
  if (requested?.snapshots) {
    const list = requested.snapshots.list === true &&
      (!advertised || advertised.snapshots?.list === true) &&
      typeof provider.snapshots?.list === "function";
    const create = requested.snapshots.create === true &&
      (!advertised || advertised.snapshots?.create === true) &&
      typeof provider.snapshots?.create === "function";
    const revert = requested.snapshots.revert === true &&
      (!advertised || advertised.snapshots?.revert === true) &&
      typeof provider.snapshots?.revert === "function";
    const del = requested.snapshots.delete === true &&
      (!advertised || advertised.snapshots?.delete === true) &&
      typeof provider.snapshots?.delete === "function";
    if (list || create || revert || del) {
      out.snapshots = {
        ...(list ? { list: true } : {}),
        ...(create ? { create: true } : {}),
        ...(revert ? { revert: true } : {}),
        ...(del ? { delete: true } : {}),
      };
    }
  }
  return out;
}

export function validateTargetMode(value: unknown): TargetMode {
  if (value === undefined) return "static";
  if (value === "static" || value === "pool") return value;
  throw new HarnessError(
    "params",
    'Target mode must be "static" or "pool"',
  );
}

export interface TargetPoolLimits {
  readonly maxInstances: number;
  readonly maxScopeInstances: number;
  readonly defaultTtlHours: number;
  readonly maxTtlHours: number;
}

export interface TargetPoolCapacity {
  readonly active: number;
  readonly max: number;
  readonly available: number;
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return value;
  }
  return fallback;
}

function positiveNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

/** Extract effective pool quotas and TTL bounds from a pool target's configuration. */
export function poolLimitsOf(pool: TargetRecord): TargetPoolLimits {
  const maxInstances = positiveInt(
    pool.config.maxInstances,
    DEFAULT_POOL_MAX_INSTANCES,
  );
  const rawScopeMax = pool.config.maxInstancesPerScope ??
    pool.config.maxScopeInstances;
  const maxScopeInstances = Math.min(
    maxInstances,
    positiveInt(rawScopeMax, maxInstances),
  );
  const maxTtlHours = positiveNumber(
    pool.config.maxTtlHours,
    DEFAULT_POOL_MAX_TTL_HOURS,
  );
  const defaultTtlHours = Math.min(
    maxTtlHours,
    positiveNumber(pool.config.defaultTtlHours, DEFAULT_POOL_DEFAULT_TTL_HOURS),
  );
  return {
    maxInstances,
    maxScopeInstances,
    defaultTtlHours,
    maxTtlHours,
  };
}

/** Compute the next sliding idle expiry for a fork without ever shortening its current TTL. */
export function computeRenewedForkExpiry(
  now: number,
  currentExpiry: number,
  idleTtlMs: number,
): number {
  if (!Number.isFinite(now) || !Number.isFinite(idleTtlMs) || idleTtlMs <= 0) {
    return currentExpiry;
  }
  return Math.max(currentExpiry, Math.round(now + idleTtlMs));
}

export function validatePoolForkOverrides(
  poolCapability: TargetPoolCapability,
  pool: TargetRecord,
  overrides: Readonly<Record<string, unknown>> | undefined,
): void {
  if (poolCapability.validateForkOverrides) {
    poolCapability.validateForkOverrides(pool, overrides);
    return;
  }
  const keys = Object.keys(overrides ?? {});
  if (keys.length > 0) {
    throw new TargetError(
      "invalid_request",
      `Pool provider "${pool.provider}" does not support fork overrides: ${
        keys.sort().join(", ")
      }`,
      { status: 400 },
    );
  }
}

function toProtocolField(field: TargetProviderField): FormField {
  const base = {
    key: field.key,
    ...(field.title !== undefined ? { title: field.title } : {}),
    ...(field.description !== undefined
      ? { description: field.description }
      : {}),
    ...(field.required !== undefined ? { required: field.required } : {}),
    ...(field.secret !== undefined ? { secret: field.secret } : {}),
    ...(field.hidden !== undefined ? { hidden: field.hidden } : {}),
    ...(field.when !== undefined
      ? { when: field.when.map((w) => ({ ...w })) }
      : {}),
  };
  switch (field.type) {
    case "string":
      return {
        ...base,
        type: "string",
        ...(field.format !== undefined ? { format: field.format } : {}),
        ...(field.minLength !== undefined
          ? { minLength: field.minLength }
          : {}),
        ...(field.maxLength !== undefined
          ? { maxLength: field.maxLength }
          : {}),
        ...(field.pattern !== undefined ? { pattern: field.pattern } : {}),
        ...(field.placeholder !== undefined
          ? { placeholder: field.placeholder }
          : {}),
        ...(field.default !== undefined ? { default: field.default } : {}),
        ...(field.options !== undefined
          ? { options: field.options.map((o) => ({ ...o })) }
          : {}),
        ...(field.custom !== undefined ? { custom: field.custom } : {}),
      };
    case "number":
    case "integer":
      return {
        ...base,
        type: field.type,
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
        ...(field.default !== undefined ? { default: field.default } : {}),
      };
    case "boolean":
      return {
        ...base,
        type: "boolean",
        ...(field.default !== undefined ? { default: field.default } : {}),
      };
    case "multiselect":
      return {
        ...base,
        type: "multiselect",
        options: field.options.map((o) => ({ ...o })),
        ...(field.minItems !== undefined ? { minItems: field.minItems } : {}),
        ...(field.maxItems !== undefined ? { maxItems: field.maxItems } : {}),
        ...(field.custom !== undefined ? { custom: field.custom } : {}),
        ...(field.default !== undefined ? { default: [...field.default] } : {}),
      };
  }
}

/** Map a pure target-contract provider descriptor to the wire protocol descriptor. */
export function toProtocolProviderDescriptor(
  descriptor: TargetProviderDescriptor,
): ProtocolTargetProviderDescriptor {
  const caps: TargetCapabilitiesView = {};
  if (descriptor.supportedCapabilities.lifecycle) {
    caps.lifecycle = { ...descriptor.supportedCapabilities.lifecycle };
  }
  if (descriptor.supportedCapabilities.snapshots) {
    caps.snapshots = { ...descriptor.supportedCapabilities.snapshots };
  }
  return {
    kind: descriptor.kind,
    label: descriptor.label,
    ...(descriptor.description !== undefined
      ? { description: descriptor.description }
      : {}),
    modes: [...descriptor.modes],
    fields: descriptor.fields.map(toProtocolField),
    supportedCapabilities: caps,
  };
}

function targetProviderParams(
  raw: Record<string, unknown>,
): { provider: string } {
  const provider = text(raw, "provider")!.trim();
  if (!provider) {
    throw new HarnessError("params", "Target provider must not be empty");
  }
  return { provider };
}

/** Strip any descriptor-declared secret fields from wire-facing target config. */
export function stripSecretConfigFields(
  config: Readonly<Record<string, unknown>>,
  descriptor?: TargetProviderDescriptor,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  if (!descriptor) return out;
  for (const field of descriptor.fields) {
    if (field.secret) delete out[field.key];
  }
  return out;
}

/** Preserve stored secret fields on edit when the incoming edit omits or leaves them blank. */
export function preserveExistingSecretFields(
  inputConfig: Readonly<Record<string, unknown>>,
  existingConfig: Readonly<Record<string, unknown>> | undefined,
  descriptor?: TargetProviderDescriptor,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...inputConfig };
  if (!existingConfig || !descriptor) return out;
  for (const field of descriptor.fields) {
    if (!field.secret) continue;
    const incoming = out[field.key];
    const missing = incoming === undefined || incoming === null ||
      (typeof incoming === "string" && !incoming.trim());
    if (!missing) continue;
    const previous = existingConfig[field.key];
    if (
      previous !== undefined && previous !== null &&
      (typeof previous !== "string" || previous.trim().length > 0)
    ) {
      out[field.key] = previous;
    }
  }
  return out;
}

function publicPresets(
  provider: TargetProvider,
  presets: readonly TargetPreset[],
): TargetPresetView[] {
  return presets.filter((preset) => TARGET_ID_PATTERN.test(preset.id)).map(
    (preset) => ({
      id: preset.id,
      label: preset.label,
      ...(preset.detail !== undefined ? { detail: preset.detail } : {}),
      mode: preset.mode,
      config: stripSecretConfigFields(
        provider.publicConfig(preset.config),
        provider.descriptor,
      ),
      capabilities: intersectProviderCapabilities(
        preset.capabilities,
        provider,
        provider.descriptor.supportedCapabilities,
      ),
    }),
  );
}

function upsertParams(raw: Record<string, unknown>): TargetUpsertInput {
  const id = validateTargetID(text(raw, "id")!);
  const label = text(raw, "label")!.trim();
  if (!label) {
    throw new HarnessError("params", "Target label must not be empty");
  }
  const { provider } = targetProviderParams(raw);
  const mode = validateTargetMode(raw.mode);
  const config = object(raw.config);
  const capabilities = validateTargetCapabilities(raw.capabilities);
  const createOnly = raw.createOnly;
  if (createOnly !== undefined && typeof createOnly !== "boolean") {
    throw new HarnessError("params", "Expected createOnly boolean");
  }
  return { id, label, provider, mode, config, capabilities, createOnly };
}

function rejectTargetConflict(
  existing: StoredComputeTarget | undefined,
  input: TargetUpsertInput,
): void {
  if (existing && input.createOnly) {
    throw new OperationFailure("rejected", "targets.exists", undefined, {
      reason: `A compute target with ID "${input.id}" is already configured.`,
    });
  }
}

function grantParams(raw: Record<string, unknown>): TargetGrantInput {
  return {
    scope: validateTargetScope(raw.scope),
    targetID: validateTargetID(text(raw, "targetID")!),
  };
}

function removeParams(raw: Record<string, unknown>): { id: string } {
  return { id: validateTargetID(text(raw, "id")!) };
}

function destroyForkParams(raw: Record<string, unknown>): { id: string } {
  return { id: validateForkID(text(raw, "id")!) };
}

function receiptValue(value: unknown): true {
  if (value !== true) throw new TypeError("Invalid targets change receipt");
  return true;
}

export function parseTargetSummaryReceipt(
  value: unknown,
): ComputeTargetSummary {
  const raw = object(value);
  const id = validateTargetID(text(raw, "id")!);
  const label = text(raw, "label")!.trim();
  const provider = text(raw, "provider")!.trim();
  if (!label || !provider) {
    throw new TypeError("Invalid target-upserted receipt");
  }
  const config = { ...object(raw.config) };
  const mode = raw.mode === undefined
    ? "static"
    : raw.mode === "static" || raw.mode === "pool"
    ? raw.mode
    : (() => {
      throw new TypeError("Invalid target-upserted receipt");
    })();
  const capabilities = validateTargetCapabilities(raw.capabilities);
  const { revision, createdAt, updatedAt } = raw;
  if (
    typeof revision !== "number" || !Number.isInteger(revision) ||
    typeof createdAt !== "number" || typeof updatedAt !== "number"
  ) {
    throw new TypeError("Invalid target-upserted receipt");
  }
  return {
    id,
    label,
    provider,
    mode,
    config,
    capabilities,
    revision,
    createdAt,
    updatedAt,
  };
}

const changed = metadataReceipt("targets-changed", receiptValue);
const upsertedReceipt = metadataReceipt(
  "target-upserted",
  parseTargetSummaryReceipt,
);

function grantKey(scope: TargetScope, targetID: string): string {
  return `${scope.kind}\0${scope.id}\0${targetID}`;
}

function parseGrantKey(
  encoded: string,
): { scope: TargetScope; targetID: string } {
  const [kind, id, targetID] = encoded.split("\0");
  return {
    scope: { kind: kind as TargetScope["kind"], id },
    targetID,
  };
}

function targetsResource() {
  return { resource: "targets" };
}

const LEGACY_INTERNAL_MODE_KEY = "__" + "otkMode";

export function targetModeFromStored(row: StoredComputeTarget): TargetMode {
  if (row.mode === "pool") return "pool";
  return row.config[LEGACY_INTERNAL_MODE_KEY] === "pool" ? "pool" : "static";
}

function stripInternalConfigKeys(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (!(LEGACY_INTERNAL_MODE_KEY in config)) return { ...config };
  const out = { ...config };
  delete out[LEGACY_INTERNAL_MODE_KEY];
  return out;
}

export function storedToTargetRecord(row: StoredComputeTarget): TargetRecord {
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    mode: targetModeFromStored(row),
    config: stripInternalConfigKeys(row.config),
    capabilities: row.capabilities as TargetCapabilities,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function storedToTargetSummary(
  row: StoredComputeTarget,
  provider?: TargetProvider,
): ComputeTargetSummary {
  const cleanConfig = stripInternalConfigKeys(row.config);
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    mode: targetModeFromStored(row),
    config: provider
      ? stripSecretConfigFields(
        provider.publicConfig(cleanConfig),
        provider.descriptor,
      )
      : {},
    capabilities: row.capabilities as TargetCapabilitiesView,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function storedToForkSummary(row: StoredTargetFork): TargetForkSummary {
  return {
    id: row.id,
    poolID: row.poolID,
    provider: row.provider,
    state: row.state,
    ownerScope: { ...row.ownerScope },
    label: row.label,
    ttlExpiresAt: row.ttlExpiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const TARGET_SECURITY_FIELDS = [
  "host",
  "sshUser",
  "sshKeyPath",
  "knownHosts",
  "workspace",
  "uri",
  "domain",
] as const;

export type TargetSecurityField = (typeof TARGET_SECURITY_FIELDS)[number];

/** Return which security-relevant config fields changed between two target configs. */
export function diffTargetSecurityFields(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): string[] {
  const changedFields: string[] = [];
  for (const field of TARGET_SECURITY_FIELDS) {
    if (JSON.stringify(previous[field]) !== JSON.stringify(next[field])) {
      changedFields.push(field);
    }
  }
  return changedFields;
}

export type TargetBrokerOperation =
  | "status"
  | "exec"
  | "sync"
  | "pull"
  | "start"
  | "stop"
  | "snapshot"
  | "fork"
  | "destroy";

export type ResolvedCallerTarget =
  | {
    readonly kind: "static";
    readonly target: TargetRecord;
    readonly provider: TargetProvider;
    readonly poolID?: undefined;
  }
  | {
    readonly kind: "pool";
    readonly target: TargetRecord;
    readonly provider: TargetProvider;
    readonly poolID: string;
  }
  | {
    readonly kind: "fork";
    readonly target: TargetRecord;
    readonly provider: TargetProvider;
    readonly fork: StoredTargetFork;
    readonly pool: TargetRecord;
    readonly poolID: string;
  };

export type ResolveCallerResult =
  | { readonly ok: true; readonly resolved: ResolvedCallerTarget }
  | { readonly ok: false; readonly reason: "not_found" }
  | {
    readonly ok: false;
    readonly reason: "unavailable";
    readonly providerKind: string;
  };

export function isOperationAllowed(
  kind: ResolvedCallerTarget["kind"],
  operation: TargetBrokerOperation,
): boolean {
  if (kind === "pool") return operation === "fork";
  if (kind === "static") {
    return operation !== "fork" && operation !== "destroy";
  }
  return operation !== "fork";
}

export interface ForkFromPoolInput {
  readonly name?: string;
  readonly ttlHours?: number;
  readonly overrides?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface ForkFromPoolResult {
  readonly fork: StoredTargetFork;
  readonly workspace: string;
}

export interface DestroyForkOptions {
  readonly signal?: AbortSignal;
  readonly allowRetryDestroying?: boolean;
  readonly deleteRow?: (forkID: string) => void;
}

export interface DestroyForkResult {
  readonly destroyed: boolean;
  readonly alreadyGone: boolean;
}

export interface TargetsFeatureHooks {
  onRevoke?(scope: TargetScope, targetID: string): Promise<void> | void;
  onRemove?(targetID: string): Promise<void> | void;
  onEdit?(
    targetID: string,
    changedSecurityFields: readonly string[],
  ): Promise<void> | void;
  scopeActive?(scope: TargetScope): boolean;
  listenScopeChanges?(changed: () => void): () => void;
}

/** Server-owned compute targets registry, live scope grants, ephemeral pools, and RPC surface. */
export class TargetsFeature implements FrameSource {
  readonly #providers = new Map<string, TargetProvider>();
  readonly #listeners = new Set<(frame: ServerFrame) => void>();
  readonly #authorizationListeners = new Set<() => void>();
  readonly #hooks = new Set<TargetsFeatureHooks>();
  readonly #stopHooks = new Map<TargetsFeatureHooks, () => void>();
  readonly #creating = new Set<string>();
  readonly #destroying = new Map<string, Promise<DestroyForkResult>>();
  #knownGrants: Set<string>;
  #frame: TargetsFrame;
  #body: string;
  #closed = false;
  #queued = false;
  #stopStore: () => void;

  constructor(
    readonly store: ComputeTargetsStore,
    providers: readonly TargetProvider[] = [],
    hooks?: TargetsFeatureHooks,
  ) {
    if (hooks) {
      this.addHooks(hooks);
    }
    for (const provider of providers) {
      this.#providers.set(provider.kind, provider);
    }
    const initialBody = this.#readBody();
    this.#knownGrants = new Set(
      initialBody.grants.map((grant) => grantKey(grant.scope, grant.targetID)),
    );
    this.#body = JSON.stringify(initialBody);
    this.#frame = {
      t: "targets",
      revision: 1,
      ...initialBody,
    };
    this.#stopStore = store.listen(() => {
      this.#authorizationChanged();
      this.#queue();
    });
  }

  #effectiveCapabilities(row: StoredComputeTarget): TargetCapabilitiesView {
    const raw = row.capabilities as TargetCapabilitiesView;
    const provider = this.#providers.get(row.provider);
    if (!provider) return raw;
    if (!provider.snapshotCapabilitiesFor) {
      return intersectProviderCapabilities(raw, provider);
    }
    const advertised = provider.descriptor.supportedCapabilities;
    return intersectProviderCapabilities(
      raw,
      provider,
      row.mode !== "pool"
        ? {
          ...advertised,
          snapshots: provider.snapshotCapabilitiesFor(row.config),
        }
        : advertised,
    );
  }

  #summary(row: StoredComputeTarget): ComputeTargetSummary {
    const provider = this.#providers.get(row.provider);
    return {
      ...storedToTargetSummary(row, provider),
      capabilities: this.#effectiveCapabilities(row),
    };
  }

  #record(row: StoredComputeTarget): TargetRecord {
    return {
      ...storedToTargetRecord(row),
      capabilities: this.#effectiveCapabilities(row) as TargetCapabilities,
    };
  }

  #forkToTargetRecord(
    fork: StoredTargetFork,
    pool: TargetRecord,
  ): TargetRecord {
    const provider = this.#providers.get(fork.provider);
    const capabilities = provider?.snapshotCapabilitiesFor
      ? intersectProviderCapabilities(pool.capabilities, provider, {
        ...provider.descriptor.supportedCapabilities,
        snapshots: provider.snapshotCapabilitiesFor(fork.config),
      })
      : pool.capabilities;
    return {
      id: fork.id,
      label: fork.label,
      provider: fork.provider,
      mode: "static",
      config: { ...fork.config },
      capabilities,
      revision: pool.revision,
      createdAt: fork.createdAt,
      updatedAt: fork.updatedAt,
    };
  }

  providerDescriptors(): ProtocolTargetProviderDescriptor[] {
    return [...this.#providers.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind))
      .map((provider) => toProtocolProviderDescriptor(provider.descriptor));
  }

  #readBody(): {
    targets: ComputeTargetSummary[];
    grants: TargetsFrame["grants"];
    providers: ProtocolTargetProviderDescriptor[];
    forks: TargetForkSummary[];
  } {
    const targets = this.store.list().map((row) => this.#summary(row));
    const grants = this.store.grants().map((grant) => ({
      scope: { ...grant.scope },
      targetID: grant.targetID,
      grantedAt: grant.grantedAt,
    }));
    const providers = this.providerDescriptors();
    const forks = this.store.listForks().map(storedToForkSummary);
    return { targets, grants, providers, forks };
  }

  #isScopeActive(scope: TargetScope): boolean {
    for (const hooks of this.#hooks) {
      if (hooks.scopeActive && !hooks.scopeActive(scope)) {
        return false;
      }
    }
    return true;
  }

  async #notifyRevoke(scope: TargetScope, targetID: string): Promise<void> {
    await Promise.allSettled(
      [...this.#hooks].map((hooks) =>
        Promise.resolve(hooks.onRevoke?.(scope, targetID))
      ),
    );
  }

  async #notifyRemove(targetID: string): Promise<void> {
    await Promise.allSettled(
      [...this.#hooks].map((hooks) =>
        Promise.resolve(hooks.onRemove?.(targetID))
      ),
    );
  }

  async #notifyEdit(
    targetID: string,
    changedSecurityFields: readonly string[],
  ): Promise<void> {
    await Promise.allSettled(
      [...this.#hooks].map((hooks) =>
        Promise.resolve(hooks.onEdit?.(targetID, changedSecurityFields))
      ),
    );
  }

  registerProvider(provider: TargetProvider): void {
    this.#providers.set(provider.kind, provider);
    this.#queue();
  }

  provider(kind: string): TargetProvider | undefined {
    return this.#providers.get(kind);
  }

  addHooks(hooks: TargetsFeatureHooks): () => void {
    if (this.#closed) return () => {};
    const existing = this.#stopHooks.get(hooks);
    if (existing) return existing;
    this.#hooks.add(hooks);
    const stopScope = hooks.listenScopeChanges?.(() =>
      this.#authorizationChanged()
    );
    const stop = () => {
      if (!this.#stopHooks.delete(hooks)) return;
      this.#hooks.delete(hooks);
      try {
        stopScope?.();
      } finally {
        this.#authorizationChanged();
      }
    };
    this.#stopHooks.set(hooks, stop);
    this.#authorizationChanged();
    return stop;
  }

  #authorizationChanged(): void {
    if (this.#closed) return;
    for (const changed of this.#authorizationListeners) changed();
  }

  #queue(): void {
    if (this.#closed || this.#queued) return;
    this.#queued = true;
    queueMicrotask(() => {
      this.#queued = false;
      if (!this.#closed) this.#publish();
    });
  }

  #publish(): TargetsFrame {
    const body = this.#readBody();
    const nextGrantKeys = new Set(
      body.grants.map((grant) => grantKey(grant.scope, grant.targetID)),
    );
    const vanished: { scope: TargetScope; targetID: string }[] = [];
    for (const encoded of this.#knownGrants) {
      if (!nextGrantKeys.has(encoded)) {
        vanished.push(parseGrantKey(encoded));
      }
    }
    this.#knownGrants = nextGrantKeys;
    if (!this.#closed) {
      for (const { scope, targetID } of vanished) {
        void this.#notifyRevoke(scope, targetID);
      }
    }
    const serialized = JSON.stringify(body);
    if (serialized === this.#body) return this.#frame;
    this.#body = serialized;
    const next: TargetsFrame = {
      t: "targets",
      revision: this.#frame.revision + 1,
      ...body,
    };
    this.#frame = next;
    if (!this.#closed) {
      for (const listener of this.#listeners) listener(next);
    }
    return next;
  }

  snapshot(): TargetsFrame {
    return {
      t: "targets",
      revision: this.#frame.revision,
      ...this.#readBody(),
    };
  }

  snapshotData(): TargetsSnapshot {
    const { t: _t, ...rest } = this.snapshot();
    return rest;
  }

  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Authorization can change without a different wire snapshot (scope liveness). */
  listenAuthorization(changed: () => void): () => void {
    if (this.#closed) return () => {};
    this.#authorizationListeners.add(changed);
    return () => this.#authorizationListeners.delete(changed);
  }

  /** Live check: scope must be active (if a scope checker is wired) and granted. */
  isGrantedLive(scope: TargetScope, targetID: string): boolean {
    if (!this.#isScopeActive(scope)) {
      return false;
    }
    return this.store.isGranted(scope, targetID);
  }

  /** Targets currently granted to `scope`, checking scope liveness dynamically. */
  targetsForScope(scope: TargetScope): TargetRecord[] {
    if (!this.#isScopeActive(scope)) {
      return [];
    }
    const ids = this.store.grantsForScope(scope);
    const out: TargetRecord[] = [];
    for (const id of ids) {
      const row = this.store.get(id);
      if (row) out.push(this.#record(row));
    }
    return out;
  }

  /** Ready ephemeral forks owned by `scope` whose parent pool grant is still live. */
  readyForksForScope(
    scope: TargetScope,
  ): {
    readonly fork: StoredTargetFork;
    readonly target: TargetRecord;
    readonly pool: TargetRecord;
  }[] {
    if (!this.#isScopeActive(scope)) return [];
    const forks = this.store.listForks({
      ownerScope: scope,
      state: "ready",
    });
    const out: {
      readonly fork: StoredTargetFork;
      readonly target: TargetRecord;
      readonly pool: TargetRecord;
    }[] = [];
    for (const fork of forks) {
      if (!this.isGrantedLive(scope, fork.poolID)) continue;
      const poolRow = this.store.get(fork.poolID);
      if (!poolRow) continue;
      const pool = this.#record(poolRow);
      out.push({
        fork,
        pool,
        target: this.#forkToTargetRecord(fork, pool),
      });
    }
    return out;
  }

  /** Unified caller resolution for static targets, pool targets, and caller-owned ready forks. */
  resolveForCaller(scope: TargetScope, id: string): ResolveCallerResult {
    if (!this.#isScopeActive(scope)) {
      return { ok: false, reason: "not_found" };
    }
    const fork = this.store.getFork(id);
    if (fork) {
      if (
        fork.state !== "ready" ||
        fork.ownerScope.kind !== scope.kind ||
        fork.ownerScope.id !== scope.id ||
        !this.isGrantedLive(scope, fork.poolID)
      ) {
        return { ok: false, reason: "not_found" };
      }
      const poolRow = this.store.get(fork.poolID);
      if (!poolRow) return { ok: false, reason: "not_found" };
      const provider = this.#providers.get(fork.provider);
      if (!provider) {
        return {
          ok: false,
          reason: "unavailable",
          providerKind: fork.provider,
        };
      }
      const pool = this.#record(poolRow);
      return {
        ok: true,
        resolved: {
          kind: "fork",
          fork,
          pool,
          poolID: fork.poolID,
          provider,
          target: this.#forkToTargetRecord(fork, pool),
        },
      };
    }

    const row = this.store.get(id);
    if (!row || !this.isGrantedLive(scope, id)) {
      return { ok: false, reason: "not_found" };
    }
    const provider = this.#providers.get(row.provider);
    if (!provider) {
      return { ok: false, reason: "unavailable", providerKind: row.provider };
    }
    const target = this.#record(row);
    if (target.mode === "pool") {
      return {
        ok: true,
        resolved: {
          kind: "pool",
          target,
          provider,
          poolID: target.id,
        },
      };
    }
    return {
      ok: true,
      resolved: {
        kind: "static",
        target,
        provider,
      },
    };
  }

  getTarget(id: string): TargetRecord | undefined {
    const row = this.store.get(id);
    return row ? this.#record(row) : undefined;
  }

  listPools(): TargetRecord[] {
    return this.store.list()
      .map((row) => this.#record(row))
      .filter((target) => target.mode === "pool");
  }

  /** Live pool capacity matching `reserveForkIntent`'s `pool_limit` predicate 1:1. */
  poolCapacity(pool: TargetRecord): TargetPoolCapacity {
    const max = poolLimitsOf(pool).maxInstances;
    const active = this.store.countForksForPool(pool.id);
    return {
      active,
      max,
      available: Math.max(0, max - active),
    };
  }

  /** Fork an ephemeral instance from a granted pool with durable pre-create intent and post-fork grant verification. */
  async forkFromPool(
    scope: TargetScope,
    poolID: string,
    input: ForkFromPoolInput = {},
  ): Promise<ForkFromPoolResult> {
    const resolved = this.resolveForCaller(scope, poolID);
    if (!resolved.ok) {
      if (resolved.reason === "unavailable") {
        throw new TargetError("unavailable", "Target unavailable", {
          status: 503,
        });
      }
      throw new TargetError("not_found", "Target not found", { status: 404 });
    }
    if (resolved.resolved.kind !== "pool") {
      throw new TargetError(
        "mode_not_supported",
        "Target does not support fork",
        { status: 403 },
      );
    }
    const { target: pool, provider } = resolved.resolved;
    if (!provider.pool) {
      throw new TargetError(
        "capability_disabled",
        "Target provider does not support pooling",
        { status: 403 },
      );
    }
    if (input.ttlHours !== undefined) {
      if (
        typeof input.ttlHours !== "number" ||
        !Number.isFinite(input.ttlHours) ||
        input.ttlHours <= 0
      ) {
        throw new TargetError(
          "invalid_request",
          "ttlHours must be a positive number",
          { status: 400 },
        );
      }
    }
    const trimmedName = input.name?.trim() || undefined;
    if (trimmedName && trimmedName.length > 64) {
      throw new TargetError(
        "invalid_request",
        "Fork name must be 64 characters or fewer",
        { status: 400 },
      );
    }

    const overrides = validateTargetForkOverrides(input.overrides);
    validatePoolForkOverrides(provider.pool, pool, overrides);
    const limits = poolLimitsOf(pool);
    const effectiveTtlHours = Math.min(
      input.ttlHours ?? limits.defaultTtlHours,
      limits.maxTtlHours,
    );
    const now = this.store.clock();
    const ttlExpiresAt = now + Math.round(effectiveTtlHours * 3_600_000);
    const instanceID = generateForkID();
    const installID = this.store.installation();
    const label = trimmedName ?? `${pool.label} (${instanceID})`;

    const reserved = this.store.reserveForkIntent({
      id: instanceID,
      poolID: pool.id,
      provider: pool.provider,
      ownerScope: scope,
      label,
      ttlExpiresAt,
      maxPoolInstances: limits.maxInstances,
      maxScopeInstances: limits.maxScopeInstances,
      initialDestroyMeta: {
        provider: pool.provider,
        poolID: pool.id,
        instanceID,
        installID,
      },
    });
    if (!reserved.ok) {
      if (reserved.reason === "pool_limit") {
        throw new TargetError(
          "pool_limit",
          `Pool instance limit (${limits.maxInstances}) reached`,
          { status: 429 },
        );
      }
      if (reserved.reason === "scope_limit") {
        throw new TargetError(
          "scope_limit",
          `Scope instance limit (${limits.maxScopeInstances}) reached`,
          { status: 429 },
        );
      }
      throw new TargetError("not_found", "Target not found", { status: 404 });
    }
    this.#publish();

    this.#creating.add(instanceID);
    try {
      let created;
      try {
        created = await provider.pool.fork(
          pool,
          {
            instanceID,
            installID,
            ttlExpiresAt,
            ...(trimmedName ? { name: trimmedName } : {}),
            ...(overrides ? { overrides } : {}),
            recordDestroyMeta: (externalRef, destroyMeta) => {
              if (
                !this.store.checkpointForkResources(
                  instanceID,
                  externalRef,
                  destroyMeta,
                )
              ) {
                throw new TargetError(
                  "cancelled",
                  "Target fork was destroyed during creation",
                  {
                    status: 409,
                  },
                );
              }
            },
          },
          input.signal,
        );
      } catch (error) {
        this.store.markForkFailed(instanceID);
        this.#publish();
        throw error;
      }

      const revokedMidFork = !this.isGrantedLive(scope, pool.id) ||
        !this.store.get(pool.id);
      const abortedMidFork = input.signal?.aborted === true;
      if (revokedMidFork || abortedMidFork) {
        // Persist destroy metadata first so any transient destroy error remains recoverable by the reaper.
        this.store.markForkFailed(instanceID, {
          externalRef: created.externalRef,
          destroyMeta: created.destroyMeta,
        });
        this.#publish();
        try {
          await this.destroyFork(instanceID);
        } catch {
          // Leave `failed` row with full destroy metadata for reaper retry.
        }
        if (revokedMidFork) {
          throw new TargetError("not_found", "Target not found", {
            status: 404,
          });
        }
        throw new TargetError("cancelled", "Target operation cancelled", {
          status: 499,
        });
      }

      const ready = this.store.markForkReady(
        instanceID,
        created.externalRef,
        created.config,
        created.destroyMeta,
      );
      if (!ready) {
        // Concurrently transitioned out of `creating` (e.g. operator destroyed it mid-fork).
        try {
          await provider.pool.destroy(created.destroyMeta, created.externalRef);
          this.store.deleteForkRecord(instanceID);
        } catch {
          this.store.markForkFailed(instanceID, {
            externalRef: created.externalRef,
            destroyMeta: created.destroyMeta,
          });
        }
        this.#publish();
        throw new TargetError(
          "cancelled",
          "Target fork was destroyed during creation",
          { status: 409 },
        );
      }
      this.#publish();
      return {
        fork: ready,
        workspace: provider.workspaceOf(ready.config),
      };
    } finally {
      this.#creating.delete(instanceID);
    }
  }

  /** Return true while an in-process `forkFromPool` call is actively creating `instanceID`. */
  isCreatingFork(instanceID: string): boolean {
    return this.#creating.has(instanceID);
  }

  /** Slide an active fork's idle TTL window forward (fast, synchronous, fail-safe). */
  touchForkActivity(instanceID: string, now?: number): boolean {
    try {
      const fork = this.store.getFork(instanceID);
      if (!fork || (fork.state !== "ready" && fork.state !== "creating")) {
        return false;
      }
      const poolRow = this.store.get(fork.poolID);
      const limits = poolRow ? poolLimitsOf(this.#record(poolRow)) : {
        maxInstances: DEFAULT_POOL_MAX_INSTANCES,
        maxScopeInstances: DEFAULT_POOL_MAX_INSTANCES,
        defaultTtlHours: DEFAULT_POOL_DEFAULT_TTL_HOURS,
        maxTtlHours: DEFAULT_POOL_MAX_TTL_HOURS,
      };
      const effectiveHours = Math.min(
        limits.defaultTtlHours,
        limits.maxTtlHours,
      );
      const idleTtlMs = Math.round(effectiveHours * 3_600_000);
      const at = now ?? this.store.clock();
      const nextExpiresAt = computeRenewedForkExpiry(
        at,
        fork.ttlExpiresAt,
        idleTtlMs,
      );
      if (nextExpiresAt <= fork.ttlExpiresAt) return false;
      return this.store.renewForkTtl(instanceID, nextExpiresAt);
    } catch {
      return false;
    }
  }

  /** Single-flight compare-and-set fork destruction; deletes DB row ONLY after verified provider destruction. */
  destroyFork(
    forkID: string,
    options: DestroyForkOptions = {},
  ): Promise<DestroyForkResult> {
    const existing = this.#destroying.get(forkID);
    if (existing) return existing;

    const run = (async (): Promise<DestroyForkResult> => {
      const claimed = this.store.compareAndSetDestroying(forkID, {
        allowRetryDestroying: options.allowRetryDestroying,
      });
      if (!claimed) {
        return { destroyed: false, alreadyGone: true };
      }
      this.#publish();
      await this.#notifyRemove(forkID);

      const provider = this.#providers.get(claimed.provider);
      if (!provider?.pool) {
        this.store.markForkFailed(forkID);
        this.#publish();
        throw new TargetError(
          "unavailable",
          "Target provider unavailable",
          { status: 503 },
        );
      }

      try {
        if (claimed.externalRef) {
          await provider.pool.destroy(
            claimed.destroyMeta,
            claimed.externalRef,
            options.signal,
          );
        } else if (provider.pool.listManaged) {
          const poolRow = this.store.get(claimed.poolID);
          if (poolRow) {
            const managed = await provider.pool.listManaged(
              this.#record(poolRow),
              this.store.installation(),
              options.signal,
            );
            const match = managed.find((item) =>
              item.instanceID === claimed.id
            );
            if (match) {
              await provider.pool.destroy(
                match.destroyMeta,
                match.externalRef,
                options.signal,
              );
            }
          }
        }
      } catch (error) {
        this.store.markForkFailed(forkID);
        this.#publish();
        throw error;
      }

      if (options.deleteRow) {
        options.deleteRow(forkID);
      } else {
        this.store.deleteForkRecord(forkID);
      }
      this.#publish();
      return { destroyed: true, alreadyGone: false };
    })();

    this.#destroying.set(forkID, run);
    return run.finally(() => {
      if (this.#destroying.get(forkID) === run) {
        this.#destroying.delete(forkID);
      }
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    this.#authorizationListeners.clear();
    const errors: unknown[] = [];
    for (const stop of [...this.#stopHooks.values(), this.#stopStore]) {
      try {
        stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "Target subscriptions failed to close");
    }
  }

  #save(
    ctx: RpcContext,
    write: (tx: StoreWrite) => void,
  ): { revision: number } {
    localWrite(ctx, (tx) => {
      write(tx);
      return true as const;
    }, changed);
    return { revision: this.#publish().revision };
  }

  register(rpc: RpcRegistry): void {
    const saved = () => ({ revision: this.#publish().revision });

    rpc.register("targets.list", {
      execution: readExecution(targetsResource),
      params: () => null,
      handler: () => ({
        revision: this.#frame.revision,
        ...this.#readBody(),
      }),
    });

    rpc.register("targets.discover", {
      execution: readExecution(targetsResource),
      params: targetProviderParams,
      handler: async (ctx, { provider: kind }) => {
        const provider = this.#providers.get(kind);
        if (!provider) {
          throw new HarnessError("params", `Unknown target provider: ${kind}`);
        }
        if (!provider.discover) return { provider: kind, presets: [] };
        const signal = ctx.execution?.signal ?? ctx.request?.signal;
        signal?.throwIfAborted();
        const existingTargets = this.store.list().map((row) =>
          this.#record(row)
        );
        const work = provider.discover({ signal, existingTargets });
        const presets = await (ctx.execution?.wait?.(work) ?? work);
        signal?.throwIfAborted();
        return { provider: kind, presets: publicPresets(provider, presets) };
      },
    });

    rpc.register("targets.upsert", {
      execution: localResultExecution(
        targetsResource,
        upsertedReceipt,
        (target) => ({
          revision: this.#publish().revision,
          target,
        }),
      ),
      params: upsertParams,
      handler: async (ctx, input) => {
        const provider = this.#providers.get(input.provider);
        if (!provider) {
          throw new HarnessError(
            "params",
            `Unknown target provider: ${input.provider}`,
          );
        }
        const existing = this.store.get(input.id);
        rejectTargetConflict(existing, input);
        if (existing && existing.provider !== input.provider) {
          throw new HarnessError(
            "params",
            `Cannot change provider for existing target ${input.id}`,
          );
        }
        const mode = input.mode ?? "static";
        if (!provider.descriptor.modes.includes(mode)) {
          throw new HarnessError(
            "params",
            `Provider ${input.provider} does not support mode "${mode}"`,
          );
        }
        if (
          existing && targetModeFromStored(existing) !== mode &&
          this.store.countForksForPool(input.id) > 0
        ) {
          throw new HarnessError(
            "params",
            `Cannot change mode for target ${input.id} while active forks exist; destroy active forks first`,
          );
        }
        const existingConfig = existing
          ? stripInternalConfigKeys(existing.config)
          : undefined;
        const candidateConfig = preserveExistingSecretFields(
          input.config,
          existingConfig,
          provider.descriptor,
        );
        let validatedConfig: Readonly<Record<string, unknown>>;
        try {
          validatedConfig = await provider.validateConfig(candidateConfig, {
            existing: existingConfig,
            mode,
            signal: ctx.execution?.signal ?? ctx.request?.signal,
          });
        } catch (error) {
          throw new HarnessError(
            "params",
            error instanceof Error ? error.message : String(error),
          );
        }
        const capabilities = intersectProviderCapabilities(
          input.capabilities,
          provider,
        );
        let previousConfig: Readonly<Record<string, unknown>> | undefined;
        const target = localWrite(ctx, (tx) => {
          const current = this.store.get(input.id);
          rejectTargetConflict(current, input);
          if (current && current.provider !== input.provider) {
            throw new HarnessError(
              "params",
              `Cannot change provider for existing target ${input.id}`,
            );
          }
          if (
            current && targetModeFromStored(current) !== mode &&
            this.store.countForksForPool(input.id) > 0
          ) {
            throw new HarnessError(
              "params",
              `Cannot change mode for target ${input.id} while active forks exist; destroy active forks first`,
            );
          }
          previousConfig = current
            ? stripInternalConfigKeys(current.config)
            : undefined;
          const stored = this.store.upsert({
            id: input.id,
            label: input.label,
            provider: input.provider,
            mode,
            config: validatedConfig,
            capabilities: capabilities as Record<string, unknown>,
          }, tx);
          return this.#summary(stored);
        }, upsertedReceipt);
        const revision = this.#publish().revision;
        if (previousConfig) {
          const changedSecurityFields = diffTargetSecurityFields(
            previousConfig,
            validatedConfig,
          );
          await this.#notifyEdit(input.id, changedSecurityFields);
        }
        return { revision, target };
      },
    });

    rpc.register("targets.remove", {
      execution: localResultExecution(targetsResource, changed, saved),
      params: removeParams,
      handler: async (ctx, { id }) => {
        let removed = false;
        localWrite(ctx, (tx) => {
          const activeForks = this.store.countForksForPool(id);
          if (activeForks > 0) {
            throw new HarnessError(
              "params",
              `Cannot remove pool "${id}" while ${activeForks} active fork(s) exist; destroy active forks first`,
            );
          }
          removed = this.store.remove(id, tx);
          return true as const;
        }, changed);
        if (removed) {
          for (const encoded of [...this.#knownGrants]) {
            if (parseGrantKey(encoded).targetID === id) {
              this.#knownGrants.delete(encoded);
            }
          }
        }
        const result = { revision: this.#publish().revision };
        if (removed) {
          await this.#notifyRemove(id);
        }
        return result;
      },
    });

    rpc.register("targets.grant", {
      execution: localResultExecution(targetsResource, changed, saved),
      params: grantParams,
      handler: (ctx, { scope, targetID }) => {
        if (!this.store.get(targetID)) {
          throw new HarnessError(
            "params",
            `Unknown compute target: ${targetID}`,
          );
        }
        if (!this.#isScopeActive(scope)) {
          throw new HarnessError(
            "params",
            `Unknown or inactive scope: ${scope.kind}:${scope.id}`,
          );
        }
        return this.#save(ctx, (tx) => {
          this.store.grant(scope, targetID, tx);
        });
      },
    });

    rpc.register("targets.revoke", {
      execution: localResultExecution(targetsResource, changed, saved),
      params: grantParams,
      handler: async (ctx, { scope, targetID }) => {
        let revoked = false;
        localWrite(ctx, (tx) => {
          revoked = this.store.revoke(scope, targetID, tx);
          return true as const;
        }, changed);
        if (revoked) {
          this.#knownGrants.delete(grantKey(scope, targetID));
        }
        const result = { revision: this.#publish().revision };
        if (revoked) {
          await this.#notifyRevoke(scope, targetID);
        }
        return result;
      },
    });

    rpc.register("targets.fork.destroy", {
      execution: localResultExecution(targetsResource, changed, saved),
      params: destroyForkParams,
      handler: async (ctx, { id }) => {
        let wroteReceipt = false;
        try {
          await this.destroyFork(id, {
            signal: ctx.execution?.signal ?? ctx.request?.signal,
            deleteRow: (forkID) => {
              localWrite(ctx, (tx) => {
                this.store.deleteForkRecord(forkID, tx);
                return true as const;
              }, changed);
              wroteReceipt = true;
            },
          });
        } catch (error) {
          throw new HarnessError(
            "params",
            error instanceof Error ? error.message : String(error),
          );
        }
        if (!wroteReceipt) {
          localWrite(ctx, () => true as const, changed);
        }
        return { revision: this.#publish().revision };
      },
    });
  }
}
