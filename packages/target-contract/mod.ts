// SPDX-License-Identifier: LGPL-3.0-only
/** Pure black-box contract for OTK compute target providers. */

export type TargetScopeKind = "program" | "project" | "other";

export interface TargetScope {
  readonly kind: TargetScopeKind;
  readonly id: string;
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
  | { readonly t: "error"; readonly message: string };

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
  | { readonly t: "error"; readonly message: string };

export interface TargetSnapshot {
  readonly name: string;
  readonly createdAt?: number;
  readonly state?: string;
}

export interface TargetProvider {
  readonly kind: string;
  validateConfig(
    config: Readonly<Record<string, unknown>>,
    options?: {
      readonly existing?: Readonly<Record<string, unknown>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<Readonly<Record<string, unknown>>>;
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
  close?(): Promise<void>;
}
