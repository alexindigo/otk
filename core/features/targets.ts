// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ComputeTargetSummary,
  ServerFrame,
  TargetCapabilitiesView,
  TargetGrantInput,
  TargetScope,
  TargetsFrame,
  TargetsSnapshot,
  TargetUpsertInput,
} from "@otk/protocol";
import type {
  ComputeTargetsStore,
  StoredComputeTarget,
  StoreWrite,
} from "@otk/store";
import type {
  TargetCapabilities,
  TargetProvider,
  TargetRecord,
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

const TARGET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function validateTargetID(id: string): string {
  const trimmed = id.trim();
  if (!TARGET_ID_PATTERN.test(trimmed)) {
    throw new HarnessError(
      "params",
      "Target ID must match ^[a-z0-9][a-z0-9._-]{0,63}$",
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
): TargetCapabilitiesView {
  const out: TargetCapabilitiesView = {};
  if (requested?.lifecycle) {
    const start = requested.lifecycle.start === true &&
      typeof provider.start === "function";
    const stop = requested.lifecycle.stop === true &&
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
      typeof provider.snapshots?.list === "function";
    const create = requested.snapshots.create === true &&
      typeof provider.snapshots?.create === "function";
    const revert = requested.snapshots.revert === true &&
      typeof provider.snapshots?.revert === "function";
    const del = requested.snapshots.delete === true &&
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

function upsertParams(raw: Record<string, unknown>): TargetUpsertInput {
  const id = validateTargetID(text(raw, "id")!);
  const label = text(raw, "label")!.trim();
  if (!label) {
    throw new HarnessError("params", "Target label must not be empty");
  }
  const provider = text(raw, "provider")!.trim();
  if (!provider) {
    throw new HarnessError("params", "Target provider must not be empty");
  }
  const config = object(raw.config);
  const capabilities = validateTargetCapabilities(raw.capabilities);
  return { id, label, provider, config, capabilities };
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

export function storedToTargetRecord(row: StoredComputeTarget): TargetRecord {
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    config: row.config,
    capabilities: row.capabilities as TargetCapabilities,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function storedToTargetSummary(
  row: StoredComputeTarget,
): ComputeTargetSummary {
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    config: { ...row.config },
    capabilities: row.capabilities as TargetCapabilitiesView,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface TargetsFeatureHooks {
  onRevoke?(scope: TargetScope, targetID: string): Promise<void> | void;
  onRemove?(targetID: string): Promise<void> | void;
  scopeActive?(scope: TargetScope): boolean;
}

/** Server-owned compute targets registry, live scope grants, and RPC surface. */
export class TargetsFeature implements FrameSource {
  readonly #providers = new Map<string, TargetProvider>();
  readonly #listeners = new Set<(frame: ServerFrame) => void>();
  #knownGrants = new Set<string>();
  #frame?: TargetsFrame;
  #body?: string;
  #closed = false;
  #queued = false;
  #stopStore: () => void;
  #hooks: TargetsFeatureHooks;

  constructor(
    readonly store: ComputeTargetsStore,
    providers: readonly TargetProvider[] = [],
    hooks: TargetsFeatureHooks = {},
  ) {
    this.#hooks = { ...hooks };
    for (const provider of providers) {
      this.#providers.set(provider.kind, provider);
    }
    this.#knownGrants = new Set(
      store.grants().map((grant) => grantKey(grant.scope, grant.targetID)),
    );
    this.#stopStore = store.listen(() => this.#queue());
  }

  #effectiveCapabilities(row: StoredComputeTarget): TargetCapabilitiesView {
    const raw = row.capabilities as TargetCapabilitiesView;
    const provider = this.#providers.get(row.provider);
    return provider ? intersectProviderCapabilities(raw, provider) : raw;
  }

  #summary(row: StoredComputeTarget): ComputeTargetSummary {
    return {
      ...storedToTargetSummary(row),
      capabilities: this.#effectiveCapabilities(row),
    };
  }

  #record(row: StoredComputeTarget): TargetRecord {
    return {
      ...storedToTargetRecord(row),
      capabilities: this.#effectiveCapabilities(row) as TargetCapabilities,
    };
  }

  registerProvider(provider: TargetProvider): void {
    this.#providers.set(provider.kind, provider);
  }

  provider(kind: string): TargetProvider | undefined {
    return this.#providers.get(kind);
  }

  setHooks(hooks: Partial<TargetsFeatureHooks>): void {
    this.#hooks = { ...this.#hooks, ...hooks };
  }

  #queue(): void {
    if (this.#closed || this.#queued) return;
    this.#queued = true;
    queueMicrotask(() => {
      this.#queued = false;
      if (!this.#closed) this.#publish();
    });
  }

  #publish(notify = true): TargetsFrame {
    const targets = this.store.list().map((row) => this.#summary(row));
    const grants = this.store.grants().map((grant) => ({
      scope: { ...grant.scope },
      targetID: grant.targetID,
      grantedAt: grant.grantedAt,
    }));
    const nextGrantKeys = new Set(
      grants.map((grant) => grantKey(grant.scope, grant.targetID)),
    );
    const vanished: { scope: TargetScope; targetID: string }[] = [];
    for (const encoded of this.#knownGrants) {
      if (!nextGrantKeys.has(encoded)) {
        vanished.push(parseGrantKey(encoded));
      }
    }
    this.#knownGrants = nextGrantKeys;
    if (notify && !this.#closed) {
      for (const { scope, targetID } of vanished) {
        void Promise.resolve(this.#hooks.onRevoke?.(scope, targetID));
      }
    }
    const body = { targets, grants };
    const serialized = JSON.stringify(body);
    if (this.#frame && serialized === this.#body) return this.#frame;
    this.#body = serialized;
    const next: TargetsFrame = {
      t: "targets",
      revision: (this.#frame?.revision ?? 0) + 1,
      ...body,
    };
    this.#frame = next;
    if (notify && !this.#closed) {
      for (const listener of this.#listeners) listener(next);
    }
    return next;
  }

  snapshot(): TargetsFrame {
    return this.#frame ?? this.#publish(false);
  }

  snapshotData(): TargetsSnapshot {
    const { t: _t, ...rest } = this.snapshot();
    return rest;
  }

  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Live check: scope must be active (if a scope checker is wired) and granted. */
  isGrantedLive(scope: TargetScope, targetID: string): boolean {
    if (this.#hooks.scopeActive && !this.#hooks.scopeActive(scope)) {
      return false;
    }
    return this.store.isGranted(scope, targetID);
  }

  /** Targets currently granted to `scope`, checking scope liveness dynamically. */
  targetsForScope(scope: TargetScope): TargetRecord[] {
    if (this.#hooks.scopeActive && !this.#hooks.scopeActive(scope)) {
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

  getTarget(id: string): TargetRecord | undefined {
    const row = this.store.get(id);
    return row ? this.#record(row) : undefined;
  }

  close(): void {
    this.#closed = true;
    this.#listeners.clear();
    this.#stopStore();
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
      handler: () => {
        const { t: _t, ...data } = this.#publish(false);
        return data;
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
        let validatedConfig: Readonly<Record<string, unknown>>;
        try {
          validatedConfig = await provider.validateConfig(input.config, {
            existing: existing?.config,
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
        const target = localWrite(ctx, (tx) => {
          const stored = this.store.upsert({
            id: input.id,
            label: input.label,
            provider: input.provider,
            config: validatedConfig,
            capabilities: capabilities as Record<string, unknown>,
          }, tx);
          return this.#summary(stored);
        }, upsertedReceipt);
        return { revision: this.#publish().revision, target };
      },
    });

    rpc.register("targets.remove", {
      execution: localResultExecution(targetsResource, changed, saved),
      params: removeParams,
      handler: async (ctx, { id }) => {
        for (const encoded of [...this.#knownGrants]) {
          if (parseGrantKey(encoded).targetID === id) {
            this.#knownGrants.delete(encoded);
          }
        }
        let removed = false;
        const result = this.#save(ctx, (tx) => {
          removed = this.store.remove(id, tx);
        });
        if (removed) {
          await this.#hooks.onRemove?.(id);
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
        if (this.#hooks.scopeActive && !this.#hooks.scopeActive(scope)) {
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
        this.#knownGrants.delete(grantKey(scope, targetID));
        let revoked = false;
        const result = this.#save(ctx, (tx) => {
          revoked = this.store.revoke(scope, targetID, tx);
        });
        if (revoked) {
          await this.#hooks.onRevoke?.(scope, targetID);
        }
        return result;
      },
    });
  }
}
