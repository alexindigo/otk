// SPDX-License-Identifier: LGPL-3.0-only
import {
  NativeReadinessPending,
  RoutedHarnessFailure,
  withHarnessFailure,
} from "../requests/harness-failure.ts";
import type { Harness } from "@otk/harness";
import {
  formAnswer,
  type FormRequest,
  type FormsCapability,
  type HarnessState,
  isCancellation,
  type OperationContext,
  OperationFailure,
  type ServerFrame,
} from "@otk/protocol";
import type { InstanceRuntime } from "../instances.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import {
  type MetadataReceipt,
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import type { RpcExecutionPolicy } from "../requests/types.ts";
import { receiptTarget } from "./placed-target.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability as requirePort } from "./session-capability.ts";
import {
  admittedHandleTarget,
  type RequestHandles,
} from "./request-handles.ts";
import { hostsReportedReads, reportedReads } from "../reports/reads.ts";
import type { SessionAdmission } from "../index/ownership.ts";

/** Classify a dispatched form against its owner's pending form inventory. */
export function reconcileFormInventory(
  rows: readonly FormRequest[],
  nativeID: string,
): "absent" | "still-pending" | "stale" {
  const match = rows.find((row) => row.id === nativeID);
  if (!match) return "absent";
  return match.fresh === false ? "stale" : "still-pending";
}

/** Route unexpected post-dispatch form errors into outcome reconciliation. */
export function normalizeFormEffectError(
  ctx: RpcContext,
  cause: unknown,
): never {
  if (
    !ctx.execution || isCancellation(cause) ||
    cause instanceof ExecutionFailure ||
    cause instanceof OperationFailure && (
        cause.outcome === "rejected" ||
        cause.outcome === "unknown" ||
        cause.outcome === "unavailable" && !!ctx.sessionReads.instances
      )
  ) throw cause;
  throw new OperationFailure("unknown", "native.unknown", cause);
}

/** Decide whether a failed or handoff-interrupted form recovery read should
 * park on the owner's readiness edge or terminate as an unknown outcome. */
export type FormRecoveryOwner = Pick<
  InstanceRuntime,
  "nativeReady" | "providerGeneration" | "nativeUnavailable"
>;

export function classifyFormRecoveryRead(
  owner: FormRecoveryOwner | undefined,
  beforeGeneration: string | undefined,
  cause?: unknown,
): "ok" | "park" | "unknown" {
  if (!owner) return cause === undefined ? "ok" : "unknown";
  if (owner.nativeUnavailable()) return "unknown";
  if (!owner.nativeReady || owner.providerGeneration !== beforeGeneration) {
    return "park";
  }
  return cause === undefined ? "ok" : "unknown";
}

function unknownFormOutcome(): never {
  throw new ExecutionFailure({
    code: "native.unknown",
    retry: "none",
    facts: {
      outcome: "unknown",
      reason:
        "Could not confirm whether the form response finished. It was not resent.",
    },
  });
}

function stillPendingFormFailure(): never {
  throw new ExecutionFailure({
    code: "form.still-pending",
    retry: "new-intent",
    facts: {
      reason:
        "The form is still pending after the interrupted response. Send your response again.",
    },
  });
}

function formExecution<P extends { requestID: string }>(
  receipt: MetadataReceipt<null>,
): RpcExecutionPolicy<P, null> {
  const base = nativeExecution(
    (p: P) => ({ resource: p.requestID }),
    receipt,
  );
  return {
    ...base,
    reconcileUnknown: true,
    async recover(ctx, record, execution) {
      if (record.receipt_kind === receipt.kind) {
        return { state: "complete", result: receipt.restore(record) };
      }
      const parsed = record.scope_resource
        ? admittedHandleTarget("form", record.scope_resource)
        : undefined;
      if (!parsed) unknownFormOutcome();
      const instances = ctx.sessionReads.instances;
      const pinned = record.scope_instance ?? undefined;
      if (parsed.instance && pinned && parsed.instance !== pinned) {
        unknownFormOutcome();
      }
      if (
        parsed.instance && !pinned && instances &&
        parsed.instance !== instances.default.descriptor.id
      ) {
        unknownFormOutcome();
      }
      const runtime = instances
        ? (pinned ? instances.get(pinned) : instances.default)
        : undefined;
      if (instances && !runtime) unknownFormOutcome();
      if (runtime) {
        execution.signal.throwIfAborted();
        if (runtime.nativeUnavailable()) unknownFormOutcome();
        if (!runtime.nativeReady) {
          throw new NativeReadinessPending(runtime.descriptor.id);
        }
      }
      const target = receiptTarget(ctx, record);
      const port = target.harness.capabilities.forms;
      if (!port) unknownFormOutcome();
      const generation = runtime?.providerGeneration;
      let rows: FormRequest[];
      try {
        rows = await withHarnessFailure(
          runtime?.descriptor.id,
          () => port.list({}, execution.signal),
        );
      } catch (cause) {
        execution.signal.throwIfAborted();
        if (classifyFormRecoveryRead(runtime, generation, cause) === "park") {
          throw cause instanceof RoutedHarnessFailure &&
              cause.outcome === "unavailable"
            ? cause
            : new RoutedHarnessFailure(
              runtime!.descriptor.id,
              new OperationFailure("unavailable", "native.unavailable", cause),
            );
        }
        unknownFormOutcome();
      }
      execution.signal.throwIfAborted();
      const readState = classifyFormRecoveryRead(runtime, generation);
      if (readState === "park") {
        throw new RoutedHarnessFailure(
          runtime!.descriptor.id,
          new OperationFailure("unavailable", "native.unavailable", undefined),
        );
      }
      if (readState === "unknown") unknownFormOutcome();
      const state = reconcileFormInventory(rows, parsed.id);
      if (state === "absent") {
        return { state: "complete", result: null };
      }
      if (state === "still-pending") stillPendingFormFailure();
      unknownFormOutcome();
    },
  };
}

function reportedFormRows(
  operations: ReturnType<
    NonNullable<ReturnType<typeof reportedReads>>["requestViews"]
  >,
  directory: string | undefined,
  handles?: RequestHandles,
  owner?: SessionAdmission,
): FormRequest[] {
  return operations.flatMap(function form(operation) {
    if (
      operation.op !== "form.upsert" ||
      directory && operation.request.directory !== directory
    ) return [];
    if (
      owner &&
      (!owner.active() ||
        (operation.request.owner.kind !== "location" &&
          !owner.owns(operation.request.owner.sessionID)))
    ) return [];
    return [
      handles && owner
        ? handles.form(owner, operation.request)
        : operation.request,
    ];
  });
}

type Partition = {
  runtime?: InstanceRuntime;
  capability: FormsCapability;
  requests: FormRequest[];
  ready: boolean;
  version: number;
  stop(): void;
};
export type SessionFormFact = Pick<FormRequest, "id" | "presentation"> & {
  sessionID: string;
};
/** Pending forms are volatile user-attention state, not a transcript or durable receipt. */
export class FormsFeature implements FrameSource {
  #owners = new Map<string, Partition>();
  #listeners = new Set<(frame: ServerFrame) => void>();
  #controller = new AbortController();
  #revision = 0;
  constructor(
    capability: FormsCapability | undefined,
    readonly diagnostic: (error: unknown) => void,
    readonly handles?: RequestHandles,
  ) {
    if (handles?.qualified || handles?.instances.expandable) {
      const add = (runtime: InstanceRuntime) => {
        const port = runtime.harness.capabilities.forms;
        if (port) this.#add(port, runtime);
      };
      for (const runtime of handles.instances.values()) add(runtime);
      this.#stopAdding = handles.instances.onAdd(add);
      this.#stopRemoving = handles.instances.onRemove((runtime) =>
        this.#remove(runtime)
      );
    } else if (capability) this.#add(capability);
  }
  #stopAdding?: () => void;
  #stopRemoving?: () => void;
  #remove(runtime: InstanceRuntime): void {
    const id = runtime.descriptor.id;
    const partition = this.#owners.get(id);
    if (partition?.runtime !== runtime) return;
    this.#owners.delete(id);
    partition.ready = false;
    partition.version++;
    partition.stop();
    this.#revision++;
    this.#publish();
  }
  #add(capability: FormsCapability, runtime?: InstanceRuntime): void {
    const partition: Partition = {
      runtime,
      capability,
      requests: [],
      ready: !runtime,
      version: 0,
      stop: () => {},
    };
    this.#owners.set(runtime?.descriptor.id ?? "", partition);
    partition.stop = capability.watch(() => {
      void this.#refresh(partition).catch(this.diagnostic);
    });
    if (partition.ready) {
      void this.#refresh(partition).catch(this.diagnostic);
    }
  }
  instanceConnection(instance: string, state: HarnessState): void {
    const partition = this.#owners.get(instance);
    if (!partition || partition.ready === (state === "connected")) return;
    partition.ready = state === "connected";
    partition.version++;
    if (partition.ready) void this.#refresh(partition);
    else {
      // Keep retained drafts and routing, but do not claim fresh attention.
      partition.requests = partition.requests.map((row) => ({
        ...row,
        fresh: false,
      }));
      this.#revision++;
      this.#publish();
    }
  }
  async #refresh(partition: Partition): Promise<void> {
    if (!partition.ready || this.#controller.signal.aborted) return;
    const version = ++partition.version;
    const owner = partition.runtime?.publication();
    try {
      const requests = await partition.capability.list(
        {},
        partition.runtime
          ? AbortSignal.any([
            this.#controller.signal,
            partition.runtime.publicationSignal,
          ])
          : this.#controller.signal,
      );
      if (
        this.#controller.signal.aborted || version !== partition.version ||
        owner && !owner.active()
      ) return;
      partition.requests = owner && this.handles
        ? requests.map((request) => this.handles!.form(owner, request))
        : requests;
      this.#revision++;
      this.#publish();
    } catch (error) {
      if (
        this.#controller.signal.aborted || version !== partition.version ||
        owner && !owner.active()
      ) {
        return;
      }
      if (!this.handles?.qualified) throw error;
      this.diagnostic(error);
    }
  }
  #snapshot(): Extract<ServerFrame, { t: "forms.pending" }> {
    return {
      t: "forms.pending",
      revision: this.#revision,
      requests: [...this.#owners.values()].flatMap((owner) => owner.requests),
    };
  }
  #publish(): void {
    const frame = this.#snapshot();
    for (const listener of this.#listeners) {
      listener(frame);
    }
  }
  /** Whether any fresh pending form belongs to this session. */
  hasPendingForSession(sessionID: string): boolean {
    for (const { requests } of this.#owners.values()) {
      for (const request of requests) {
        if (
          request.owner.kind === "session" &&
          request.owner.sessionID === sessionID &&
          request.fresh !== false
        ) {
          return true;
        }
      }
    }
    return false;
  }
  hasPendingForInstance(instance: string): boolean {
    return !!this.#owners.get(instance)?.requests.length;
  }
  locations(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const { requests } of this.#owners.values()) {
      for (const request of requests) {
        if (request.owner.kind === "location" && request.fresh !== false) {
          result[request.directory] = (result[request.directory] ?? 0) + 1;
        }
      }
    }
    return result;
  }
  /** Borrow only published session input facts; never refresh for a reader. */
  *sessionForms(sessionID?: string): IterableIterator<SessionFormFact> {
    for (const { requests } of this.#owners.values()) {
      for (const request of requests) {
        if (
          request.owner.kind !== "session" || request.fresh === false ||
          sessionID !== undefined && request.owner.sessionID !== sessionID
        ) {
          continue;
        }
        yield {
          sessionID: request.owner.sessionID,
          id: request.id,
          presentation: request.presentation,
        };
      }
    }
  }
  async snapshot(): Promise<ServerFrame> {
    await Promise.all(
      [...this.#owners.values()].map((owner) => this.#refresh(owner)),
    );
    return this.#snapshot();
  }
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  close(): void {
    this.#stopAdding?.();
    this.#stopRemoving?.();
    this.#controller.abort();
    for (const owner of this.#owners.values()) owner.stop();
    this.#listeners.clear();
  }
}
export function register(
  rpc: RpcRegistry,
  harness: Harness,
  handles?: RequestHandles,
): void {
  const reports = hostsReportedReads(harness.core);
  if (
    !reports && !harness.capabilities.forms && !handles?.qualified &&
    !handles?.instances.expandable
  ) return;
  const replied = completionReceipt("form-replied"),
    cancelled = completionReceipt("form-cancelled");
  rpc.register("form.list", {
    legacyCapability: reports ? undefined : "forms",
    execution: readExecution((
      input: { sessionID?: string; directory?: string },
    ) => input),
    params: (p) => ({
      ...(p.sessionID === undefined ? {} : { sessionID: sessionID(p)! }),
      ...(p.directory === undefined
        ? {}
        : { directory: text(p, "directory")! }),
    }),
    handler: async (ctx, input) => {
      const session = input.sessionID;
      const target = session && handles?.qualified
        ? ctx.sessionTarget(session)
        : undefined;
      const retained = session
        ? reportedReads(target?.harness.core ?? harness.core)?.requestViews(
          session,
        )
        : !handles?.qualified
        ? reportedReads(harness.core)?.requestViews()
        : undefined;
      if (retained) {
        return reportedFormRows(
          retained,
          input.directory,
          handles,
          target?.sessionAdmission,
        );
      }
      if (!handles?.qualified) {
        return await requirePort({ harness }, "forms").list(
          input,
          ctx.execution?.signal,
        );
      }
      const targets = target ? [target] : ctx.instanceTargets();
      const lists = await Promise.all(targets.map(async (target) => {
        const owner = target.sessionAdmission!;
        const port = target.harness.capabilities.forms;
        if (!owner.active() || target.available === false) return [];
        if (!port) {
          const targetRetained = reportedReads(target.harness.core)
            ?.requestViews(session);
          if (targetRetained) {
            return reportedFormRows(
              targetRetained,
              input.directory,
              handles,
              owner,
            );
          }
          if (!input.sessionID) return [];
        }
        const rows = await withHarnessFailure(
          owner.instanceID,
          () =>
            (port ?? requirePort(target, "forms")).list(
              input,
              ctx.execution?.signal,
            ),
        );
        return rows.filter((row) =>
          owner.active() &&
          (row.owner.kind === "location" || owner.owns(row.owner.sessionID))
        )
          .map((row) => handles.form(owner, row));
      }));
      return lists.flat();
    },
  });
  const execute = async (
    ctx: RpcContext,
    requestID: string,
    receipt: MetadataReceipt<null>,
    send: (
      port: FormsCapability,
      id: string,
      operation?: OperationContext,
    ) => Promise<void>,
  ) => {
    const target = handles?.route(ctx, "form", requestID) ??
      { harness, id: requestID };
    const port = requirePort(target, "forms");
    await ctx.execution?.requireNativeReady?.(target);
    return await nativeEffect(ctx, async (operation) => {
      try {
        await send(port, target.id, operation);
        return null;
      } catch (cause) {
        normalizeFormEffectError(ctx, cause);
      }
    }, receipt);
  };
  rpc.register("form.reply", {
    legacyCapability: "forms",
    execution: formExecution(replied),
    params: (p) => ({
      requestID: text(p, "requestID")!,
      answer: formAnswer(p.answer),
    }),
    handler: (ctx, p) =>
      execute(
        ctx,
        p.requestID,
        replied,
        (port, id, operation) => port.reply(id, p.answer, operation),
      ),
  });
  rpc.register("form.cancel", {
    legacyCapability: "forms",
    execution: formExecution(cancelled),
    params: (p) => ({
      requestID: text(p, "requestID")!,
      ...(p.message === undefined
        ? {}
        : { message: text(p, "message", false) }),
    }),
    handler: (ctx, p) =>
      execute(
        ctx,
        p.requestID,
        cancelled,
        (port, id, operation) => port.cancel(id, p.message, operation),
      ),
  });
}
