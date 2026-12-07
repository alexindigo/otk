// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ServerFrame,
  SigningFrame,
  SigningScope,
  SigningSet,
  SigningVolunteer,
} from "@otk/protocol";
import type { StoreWrite } from "@otk/store";
import {
  localResultExecution,
  localWrite,
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
import type { FrameSource } from "../ws/connections.ts";
import { object, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import type { SigningHolder } from "./signing-holder.ts";
import { defaultSigningScope, type SigningPolicy } from "./signing-policy.ts";

function signingScope(value: unknown): SigningScope {
  const p = object(value);
  if (p.kind === "default" && p.id === defaultSigningScope.id) {
    return defaultSigningScope;
  }
  if (p.kind === "project" || p.kind === "program") {
    return { kind: p.kind, id: text(p, "id")! };
  }
  throw new HarnessError("params", "Expected a signing scope");
}

function setParams(p: Record<string, unknown>): SigningSet {
  const scope = signingScope(p.scope);
  if (p.key === "inherit") return { scope, key: "inherit" };
  const key = object(p.key);
  return {
    scope,
    key: {
      holderID: text(key, "holderID")!,
      fingerprint: text(key, "fingerprint")!,
    },
  };
}

function volunteerParams(p: Record<string, unknown>): SigningVolunteer {
  if (typeof p.volunteered !== "boolean") {
    throw new HarnessError("params", "Expected volunteered boolean");
  }
  return {
    sourceID: text(p, "sourceID")!,
    fingerprint: text(p, "fingerprint")!,
    volunteered: p.volunteered,
  };
}

function receiptValue(value: unknown): true {
  if (value !== true) throw new TypeError("Invalid signing change receipt");
  return true;
}
const changed = metadataReceipt("signing-changed", receiptValue);

function signingResource() {
  return { resource: "signing" };
}

/** Server-owned signing publication. No browser request can ask for a signature. */
export class SigningFeature implements FrameSource {
  #frame?: SigningFrame;
  #body?: string;
  #listeners = new Set<(frame: ServerFrame) => void>();
  #closed = false;
  #queued = false;
  #stops: (() => void)[];

  constructor(
    readonly holder: SigningHolder,
    readonly policy: SigningPolicy,
    readonly user: () => string,
  ) {
    this.#stops = [
      holder.store.listen(() => this.#queue()),
      policy.programs.listen((principal) => {
        if (principal === this.user()) this.#queue();
      }),
    ];
  }

  #queue(): void {
    if (this.#closed || this.#queued) return;
    this.#queued = true;
    queueMicrotask(() => {
      this.#queued = false;
      if (!this.#closed) this.#publish();
    });
  }

  #emit(frame: ServerFrame): void {
    if (!this.#closed) { for (const listen of this.#listeners) listen(frame); }
  }

  #publish(notify = true): SigningFrame {
    const body = {
      installation: { id: this.holder.id },
      ...this.holder.view(),
      policy: this.policy.entries(this.user()),
    };
    const serialized = JSON.stringify(body);
    if (this.#frame && serialized === this.#body) return this.#frame;
    this.#body = serialized;
    const frame: SigningFrame = {
      t: "signing",
      revision: (this.#frame?.revision ?? 0) + 1,
      ...body,
    };
    this.#frame = frame;
    if (notify) this.#emit(frame);
    return frame;
  }

  snapshot(): SigningFrame {
    return this.#frame ?? this.#publish(false);
  }

  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.#closed = true;
    this.#listeners.clear();
    for (const stop of this.#stops.splice(0)) stop();
  }

  merge(retired: string, survivor: string, tx: StoreWrite): void {
    const notice = this.policy.merge(retired, survivor, tx);
    if (notice) this.policy.store.db.afterCommit(tx, () => this.#emit(notice));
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

  #set(input: SigningSet, tx: StoreWrite): void {
    this.policy.requireScope(this.user(), input.scope);
    const key = input.key === "inherit" ? undefined : input.key;
    if (key && !this.holder.volunteered(key)) {
      throw new HarnessError("params", "Signing key is not in the pool");
    }
    this.policy.store.setPolicy(input.scope, key, tx);
  }

  register(rpc: RpcRegistry): void {
    const saved = () => ({ revision: this.#publish().revision });
    rpc.register("signing.state", {
      execution: readExecution(signingResource),
      params: () => null,
      handler: async (ctx) => {
        const ready = this.holder.refresh();
        await (ctx.execution?.wait?.(ready) ?? ready);
        return this.#publish();
      },
    });
    rpc.register("signing.set", {
      execution: localResultExecution(signingResource, changed, saved),
      params: setParams,
      handler: (ctx, input) => this.#save(ctx, (tx) => this.#set(input, tx)),
    });
    rpc.register("signing.volunteer", {
      execution: localResultExecution(signingResource, changed, saved),
      params: volunteerParams,
      handler: (ctx, input) =>
        this.#save(ctx, (tx) => this.holder.volunteer(input, tx)),
    });
  }
}
