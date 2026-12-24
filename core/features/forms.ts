// SPDX-License-Identifier: LGPL-3.0-only
import { withHarnessFailure } from "../requests/harness-failure.ts";
import type { Harness } from "@otk/harness";
import {
  type FormAnswer,
  formAnswer,
  type FormRequest,
  type FormsCapability,
  type HarnessState,
  type ServerFrame,
} from "@otk/protocol";
import type { InstanceRuntime } from "../instances.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { nativeEffect, readExecution } from "../requests/policies.ts";
import { completionReceipt } from "./session-receipts.ts";
import { capability as requirePort } from "./session-capability.ts";
import type { RequestHandles } from "./request-handles.ts";
import { replyCustody } from "./reply-custody.ts";
import { hostsReportedReads, reportedReads } from "../reports/reads.ts";
import type { SessionAdmission } from "../index/ownership.ts";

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
  const reply = replyCustody({
    scope: (p: { requestID: string; answer: FormAnswer }) => ({
      resource: p.requestID,
    }),
    completion: "form-replied",
    capture: (p) => ({ ...p, method: "form.reply" }),
    handles,
  });
  const cancel = replyCustody({
    scope: (p: { requestID: string; message?: string }) => ({
      resource: p.requestID,
    }),
    completion: "form-cancelled",
    capture: (p) => ({ ...p, method: "form.cancel" }),
    handles,
  });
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
      const reads = session
        ? reportedReads(target?.harness.core ?? harness.core)
        : !handles?.qualified
        ? reportedReads(harness.core)
        : undefined;
      if (session && reads) {
        await reads.ensureRequestCoverage?.(
          session,
          "form",
          ctx.execution?.signal,
        );
      }
      const retained = session
        ? reads?.requestViews(session)
        : !handles?.qualified
        ? reads?.requestViews()
        : undefined;
      if (retained) {
        const rows = reportedFormRows(
          retained,
          input.directory,
          handles,
          target?.sessionAdmission,
        );
        if (!session && reads) {
          const seen = new Set(rows.map((row) => row.id));
          for (const form of reads.listLocationForms?.(input.directory) ?? []) {
            if (!seen.has(form.id)) rows.push(form);
          }
        }
        return rows;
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
          const targetReads = reportedReads(target.harness.core);
          if (session && targetReads) {
            await targetReads.ensureRequestCoverage?.(
              session,
              "form",
              ctx.execution?.signal,
            );
          }
          const targetRetained = targetReads?.requestViews(session);
          if (targetRetained) {
            const rows = reportedFormRows(
              targetRetained,
              input.directory,
              handles,
              owner,
            );
            if (!session && targetReads) {
              const seen = new Set(rows.map((row) => row.id));
              for (
                const form of targetReads.listLocationForms?.(
                  input.directory,
                ) ?? []
              ) {
                const qualified = handles.form(owner, form);
                if (!seen.has(qualified.id)) rows.push(qualified);
              }
            }
            return rows;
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
  rpc.register("form.reply", {
    legacyCapability: "forms",
    execution: reply.policy,
    params: (p) => ({
      requestID: text(p, "requestID")!,
      answer: formAnswer(p.answer),
    }),
    handler: async (ctx, p) => {
      const owned = await reply.admitted(ctx);
      if (owned) return owned.result;
      const target = handles?.route(ctx, "form", p.requestID) ??
        { harness, id: p.requestID };
      await ctx.execution?.requireNativeReady?.(target);
      const port = requirePort(target, "forms");
      return nativeEffect(ctx, async (operation) => {
        await port.reply(target.id, p.answer, operation);
        return null;
      }, replied);
    },
  });
  rpc.register("form.cancel", {
    legacyCapability: "forms",
    execution: cancel.policy,
    params: (p) => ({
      requestID: text(p, "requestID")!,
      ...(p.message === undefined
        ? {}
        : { message: text(p, "message", false) }),
    }),
    handler: async (ctx, p) => {
      const owned = await cancel.admitted(ctx);
      if (owned) return owned.result;
      const target = handles?.route(ctx, "form", p.requestID) ??
        { harness, id: p.requestID };
      await ctx.execution?.requireNativeReady?.(target);
      const port = requirePort(target, "forms");
      return nativeEffect(ctx, async (operation) => {
        await port.cancel(target.id, p.message, operation);
        return null;
      }, cancelled);
    },
  });
}
