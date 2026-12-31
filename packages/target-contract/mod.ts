// SPDX-License-Identifier: LGPL-3.0-only
/** Pure black-box contract for OTK compute target providers. */

export type TargetScopeKind = "program" | "project" | "other";

export type TargetMode = "static" | "pool";

export interface TargetScope {
  readonly kind: TargetScopeKind;
  readonly id: string;
}

export interface TargetFieldOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface TargetFieldCondition {
  readonly key: string;
  readonly op: "eq" | "neq";
  readonly value: string | number | boolean;
}

interface TargetProviderFieldBase {
  readonly key: string;
  readonly title?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly secret?: boolean;
  readonly hidden?: boolean;
  readonly when?: readonly TargetFieldCondition[];
}

export type TargetProviderField =
  | (TargetProviderFieldBase & {
    readonly type: "string";
    readonly format?: "email" | "uri" | "date" | "date-time";
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: string;
    readonly placeholder?: string;
    readonly default?: string;
    readonly options?: readonly TargetFieldOption[];
    readonly custom?: boolean;
  })
  | (TargetProviderFieldBase & {
    readonly type: "number" | "integer";
    readonly minimum?: number;
    readonly maximum?: number;
    readonly default?: number;
  })
  | (TargetProviderFieldBase & {
    readonly type: "boolean";
    readonly default?: boolean;
  })
  | (TargetProviderFieldBase & {
    readonly type: "multiselect";
    readonly options: readonly TargetFieldOption[];
    readonly minItems?: number;
    readonly maxItems?: number;
    readonly custom?: boolean;
    readonly default?: readonly string[];
  });

export interface TargetProviderDescriptor {
  readonly kind: string;
  readonly label: string;
  readonly description?: string;
  readonly modes: readonly TargetMode[];
  readonly fields: readonly TargetProviderField[];
  readonly supportedCapabilities: TargetCapabilities;
}

export type TargetState =
  | "running"
  | "stopped"
  | "starting"
  | "stopping"
  | "error"
  | "unknown";

export interface TargetLifecycleCapabilities {
  readonly start?: boolean;
  readonly stop?: boolean;
}

export interface TargetSnapshotCapabilities {
  readonly list?: boolean;
  readonly create?: boolean;
  readonly revert?: boolean;
  readonly delete?: boolean;
}

export interface TargetCapabilities {
  readonly lifecycle?: TargetLifecycleCapabilities;
  readonly snapshots?: TargetSnapshotCapabilities;
}

export interface TargetRecord {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly mode?: TargetMode;
  readonly config: Readonly<Record<string, unknown>>;
  readonly capabilities: TargetCapabilities;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TargetStatus {
  readonly id: string;
  readonly state: TargetState;
  readonly workspace: string;
  readonly address?: string;
  readonly detail?: string;
}

export interface TargetExecInput {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type TargetExecEvent =
  | { readonly t: "stdout"; readonly d: string }
  | { readonly t: "stderr"; readonly d: string }
  | { readonly t: "exit"; readonly code: number; readonly signal?: string }
  | { readonly t: "error"; readonly message: string; readonly code?: string };

export interface TargetSyncInput {
  readonly subdir?: string;
  readonly stream: ReadableStream<Uint8Array>;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface TargetSyncResult {
  readonly bytes: number;
  readonly destination: string;
}

export interface TargetPullInput {
  readonly path: string;
  readonly signal?: AbortSignal;
}

export type TargetPullEvent =
  | { readonly t: "data"; readonly d: string }
  | { readonly t: "end"; readonly sha256: string; readonly size: number }
  | { readonly t: "error"; readonly message: string; readonly code?: string };

export interface TargetErrorOptions {
  readonly status?: number;
  readonly cause?: unknown;
}

/** Typed compute-target error separating container-safe messages from host diagnostics. */
export class TargetError extends Error {
  readonly code: string;
  readonly safeMessage: string;
  readonly status?: number;

  constructor(
    code: string,
    safeMessage: string,
    options?: TargetErrorOptions,
  ) {
    super(
      safeMessage,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "TargetError";
    this.code = code;
    this.safeMessage = safeMessage;
    this.status = options?.status;
  }
}

export interface SafeTargetError {
  readonly code: string;
  readonly safeMessage: string;
  readonly status: number;
}

const DEFAULT_SAFE_TARGET_ERROR: SafeTargetError = {
  code: "internal",
  safeMessage: "Target operation failed",
  status: 500,
};

const CANCELLED_SAFE_TARGET_ERROR: SafeTargetError = {
  code: "cancelled",
  safeMessage: "Target operation cancelled",
  status: 499,
};

/** Reduce any thrown error to a container-safe tuple without leaking host internals. */
export function toSafeTargetError(error: unknown): SafeTargetError {
  if (error instanceof TargetError) {
    const status = typeof error.status === "number" &&
        Number.isInteger(error.status) &&
        error.status >= 400 && error.status <= 599
      ? error.status
      : 500;
    return {
      code: error.code || "target_error",
      safeMessage: error.safeMessage || DEFAULT_SAFE_TARGET_ERROR.safeMessage,
      status,
    };
  }
  if (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === "AbortError"
  ) {
    return CANCELLED_SAFE_TARGET_ERROR;
  }
  return DEFAULT_SAFE_TARGET_ERROR;
}

export interface TargetSnapshot {
  readonly id?: string;
  readonly name: string;
  readonly createdAt?: number;
  readonly state?: string;
}

export interface TargetPoolForkInput {
  readonly instanceID: string;
  readonly installID: string;
  readonly ttlExpiresAt: number;
  readonly name?: string;
  readonly overrides?: Readonly<Record<string, unknown>>;
  /** Checkpoint allocated resources while the fork is still creating. */
  readonly recordDestroyMeta?: (
    externalRef: string,
    destroyMeta: Readonly<Record<string, unknown>>,
  ) => void;
}

/** Validate the shared request envelope. Providers own the meaning of its fields. */
export function validateTargetForkOverrides(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  const message = "overrides must be a JSON object";
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TargetError("invalid_request", message, { status: 400 });
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TargetError("invalid_request", message, { status: 400 });
  }
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TargetError(
        "invalid_request",
        `Invalid fork override: ${key}`,
        { status: 400 },
      );
    }
  }
  return { ...value };
}

/** Pools with fixed provisioning settings must not silently ignore overrides. */
export function rejectUnsupportedForkOverrides(
  provider: string,
  overrides: TargetPoolForkInput["overrides"],
): void {
  const keys = Object.keys(overrides ?? {});
  if (keys.length > 0) {
    throw new TargetError(
      "invalid_request",
      `Pool provider ${provider} does not support fork overrides: ${
        keys.join(", ")
      }`,
      { status: 400 },
    );
  }
}

export interface TargetPoolForkResult {
  readonly externalRef: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly destroyMeta: Readonly<Record<string, unknown>>;
}

export interface TargetManagedInstance {
  readonly instanceID: string;
  readonly externalRef: string;
  readonly destroyMeta: Readonly<Record<string, unknown>>;
  readonly createdAt?: number;
}

export interface TargetPoolCapability {
  /** Check provider-specific overrides without side effects before reserving a fork. */
  validateForkOverrides?(
    pool: TargetRecord,
    overrides: Readonly<Record<string, unknown>> | undefined,
  ): void;
  fork(
    pool: TargetRecord,
    input: TargetPoolForkInput,
    signal?: AbortSignal,
  ): Promise<TargetPoolForkResult>;
  destroy(
    destroyMeta: Readonly<Record<string, unknown>>,
    externalRef: string,
    signal?: AbortSignal,
  ): Promise<void>;
  listManaged?(
    pool: TargetRecord,
    installID: string,
    signal?: AbortSignal,
  ): Promise<readonly TargetManagedInstance[]>;
  /** Optional key identifying the shared inventory scope of `listManaged(pool)`.
   *  Pools of the same provider that return the same non-empty key share one
   *  `listManaged` pass per reaper sweep instead of scanning the same hypervisor
   *  repeatedly. */
  listManagedScopeKey?(pool: TargetRecord): string | undefined;
}

export interface TargetPreset {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly mode: TargetMode;
  readonly config: Readonly<Record<string, unknown>>;
  readonly capabilities?: TargetCapabilities;
}

export interface TargetDiscoverOptions {
  readonly signal?: AbortSignal;
  readonly existingTargets?: readonly TargetRecord[];
}

export interface TargetProvider {
  readonly kind: string;
  readonly descriptor: TargetProviderDescriptor;
  discover?(options?: TargetDiscoverOptions): Promise<readonly TargetPreset[]>;
  validateConfig(
    config: Readonly<Record<string, unknown>>,
    options?: {
      readonly existing?: Readonly<Record<string, unknown>>;
      readonly mode?: TargetMode;
      readonly signal?: AbortSignal;
    },
  ): Promise<Readonly<Record<string, unknown>>>;
  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown>;
  /** Narrow advertised snapshot support for an individual target. */
  snapshotCapabilitiesFor?(
    config: Readonly<Record<string, unknown>>,
  ): TargetSnapshotCapabilities | undefined;
  workspaceOf(config: Readonly<Record<string, unknown>>): string;
  status(target: TargetRecord, signal?: AbortSignal): Promise<TargetStatus>;
  exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent>;
  sync(target: TargetRecord, input: TargetSyncInput): Promise<TargetSyncResult>;
  pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent>;
  start?(target: TargetRecord, signal?: AbortSignal): Promise<void>;
  stop?(target: TargetRecord, signal?: AbortSignal): Promise<void>;
  readonly snapshots?: {
    list(
      target: TargetRecord,
      signal?: AbortSignal,
    ): Promise<readonly TargetSnapshot[]>;
    create(
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ): Promise<TargetSnapshot>;
    revert(
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ): Promise<void>;
    delete(
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ): Promise<void>;
  };
  readonly pool?: TargetPoolCapability;
  close?(): Promise<void>;
}
