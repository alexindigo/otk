// SPDX-License-Identifier: LGPL-3.0-only
import type {
  OperationContext,
  PendingReplyCustody,
  ReceiptData,
  RequestProgress,
} from "@otk/protocol";
import type { RequestRecord, StoreWrite } from "@otk/store";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";
import type {
  LocalCommand,
  LocalCommandName,
  LocalCommandResult,
} from "./durable-repository.ts";

export interface RequestExecution extends OperationContext {
  readonly admission?: import("./admission.ts").AdmissionClass;
  readonly admittedCustody?: Readonly<RequestRecord>;
  /** This entry was rebuilt from durable in-flight state, not a socket replay. */
  readonly restarted?: true;
  readonly principal?: string;
  readonly instanceID?: string;
  readonly resourceID?: string;
  /** Whether the original admission window still accepts missing input. */
  hasLiveWindow?(id: string): boolean;
  /** Persist the selected owner before native preparation or dispatch. */
  pinInstance?(instanceID: string): void | Promise<void>;
  /** Same readiness boundary as beforeEffect, for native preflight without fencing. */
  requireNativeReady?(target?: SessionTarget): void | Promise<void>;
  /** Fence work owned outside the adapter (for example, container lifecycle). */
  beforeExternalEffect?(): Promise<void>;
  /** Claim the one restart send for an exact persisted pending reply. */
  claimPendingReplyRecovery?(witness: PendingReplyCustody): Promise<void>;
  local<T>(run: (tx: StoreWrite) => T, receipt: (result: T) => ReceiptData): T;
  /** The worker commits the named effect and its terminal receipt together. */
  localCommand?<C extends LocalCommand>(
    command: C,
  ): Promise<LocalCommandResult<C>>;
}
export type RequestRecovery<R> =
  | { state: "complete"; result: R }
  | { state: "pending"; progress: RequestProgress }
  | { state: "reload" };
export interface RpcExecutionPolicy<P, R> {
  priority?: "ordinary" | "interrupt";
  /** An explicit read serving a control, not background acquisition. */
  foreground?: boolean;
  // Native-validated metadata still commits locally, but is not offline-local.
  kind: "read" | "local" | "prepared-local" | "native" | "lease";
  /** Named worker command for effects that join a local write to completion. */
  durable?: LocalCommandName;
  /** Feature-owned semantic ordering through readiness; independent intents omit it. */
  ordering?: "target";
  /** The feature can resolve a lost effect response by native identity. */
  reconcileUnknown?: boolean;
  /** Upgrade handling for a stored intent whose input was not dispatched. */
  recoverOnStart?(record: Readonly<RequestRecord>): boolean;
  /** Explicit pre-acceptance custody; admission commits this witness and its scope together. */
  custody?(ctx: RpcContext, params: P): {
    receipt: ReceiptData;
    sessionID: string;
    instanceID: string;
  } | undefined;
  /** A settled watch can retain an explicitly releasable operation lifetime. */
  lifetime?: "request";
  scope(
    params: P,
  ): { sessionID?: string; directory?: string; resource?: string };
  receipt(result: R, record?: Readonly<RequestRecord>): ReceiptData | undefined;
  /** Optional owner-current paint witness, reconstructed on durable replay. */
  taskProjection?(
    record: Readonly<RequestRecord>,
  ): import("@otk/protocol").TaskProjectionReceipt | undefined;
  /** Explicit runtime encoder for safe intermediate witnesses. */
  checkpoint?(receipt: ReceiptData): ReceiptData;
  /** Completion validation is independent of the handler's internal write result. */
  completion?(receipt: ReceiptData): ReceiptData;
  recover(
    ctx: RpcContext,
    record: Readonly<RequestRecord>,
    execution: RequestExecution,
  ): Promise<RequestRecovery<R>>;
}

export type ExecutionDurability =
  | { kind: "volatile" }
  | { kind: "receipt-fenced" }
  | { kind: "named-completion"; command: LocalCommandName }
  | { kind: "unsupported" };

/** Normalized once at registration; the raw command declaration is not retained. */
export type RegisteredRpcExecutionPolicy<P, R> = Readonly<
  Omit<RpcExecutionPolicy<P, R>, "durable"> & {
    durability: Readonly<ExecutionDurability>;
  }
>;

export interface PreparedRequest {
  readonly execution?: RegisteredRpcExecutionPolicy<never, unknown>;
  readonly scope: { sessionID?: string; directory?: string; resource?: string };
  /** Feature-normalized demand key, separate from immutable receipt input. */
  readonly semanticKey?: string;
  custody?(): ReturnType<
    NonNullable<RpcExecutionPolicy<never, unknown>["custody"]>
  >;
  /** Capture feature-owned cancellation before queued execution can be released. */
  cancelled?(request?: RpcContext["request"]): (() => void) | undefined;
  run(
    execution?: RequestExecution,
    request?: RpcContext["request"],
  ): Promise<unknown>;
}
