// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ServerFrame,
  SigningFrame,
  SigningKeyRef,
  SigningScope,
  SigningSelection,
  SigningSet,
  SigningVolunteer,
} from "@otk/protocol";
import type { StoreWrite } from "@otk/store";
import {
  localResultExecution,
  localWrite,
  readExecution,
} from "../requests/policies.ts";
import type { FrameSource } from "../ws/connections.ts";
import { object, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import type { LocalCommand } from "../requests/durable-repository.ts";
import {
  signingChangedReceipt as changed,
  type SigningPeerCompletionCommands,
  signingWriterRejection,
} from "../storage/signing-commands.ts";
import type { SigningHolder } from "./signing-holder.ts";
import { defaultSigningScope, type SigningPolicy } from "./signing-policy.ts";
import { offlineHolder } from "../peers/link.ts";
import type { SigningPeers } from "../peers/pool.ts";
import { peerAddress } from "../peers/transport.ts";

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
  const input = object(p.key);
  const key = keyReference(input);
  if (input.allowed === undefined) return { scope, key };
  if (!Array.isArray(input.allowed)) {
    throw new HarnessError("params", "Expected an allowed signing key set");
  }
  return { scope, key: signingSelection(key, input.allowed.map(keyReference)) };
}

function keyReference(value: unknown): SigningKeyRef {
  const ref = object(value);
  return {
    holderID: text(ref, "holderID")!,
    fingerprint: text(ref, "fingerprint")!,
  };
}

export function signingSelection(
  key: SigningKeyRef,
  allowed: readonly SigningKeyRef[],
): SigningSelection {
  const ordered = allowed.toSorted(function order(a, b) {
    return a.fingerprint.localeCompare(b.fingerprint) ||
      a.holderID.localeCompare(b.holderID);
  });
  if (
    !ordered.some((ref) =>
      ref.holderID === key.holderID && ref.fingerprint === key.fingerprint
    )
  ) {
    throw new HarnessError(
      "params",
      "Default signing key must be in the allowed set",
    );
  }
  if (
    new Set(
      ordered.map((ref) => JSON.stringify([ref.holderID, ref.fingerprint])),
    ).size !== ordered.length
  ) {
    throw new HarnessError("params", "Duplicate key in signing set");
  }
  return ordered.length === 1 ? key : { ...key, allowed: ordered };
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

function signingResource() {
  return { resource: "signing" };
}

function acceptParams(p: Record<string, unknown>): boolean {
  if (typeof p.accept !== "boolean") {
    throw new HarnessError("params", "Expected accept boolean");
  }
  return p.accept;
}

function peerAddressParams(p: Record<string, unknown>): string {
  try {
    return peerAddress(text(p, "address")!);
  } catch {
    throw new HarnessError("params", "Expected a peer host:port");
  }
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
    readonly peers?: SigningPeers,
  ) {
    this.#stops = [
      holder.store.listen(() => this.#queue()),
      policy.programs.listen((principal) => {
        if (principal === this.user()) this.#queue();
      }),
    ];
    if (peers) this.#stops.push(peers.listen(() => this.#queue()));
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
    const { keys, sources, pool } = this.holder.view();
    const label = this.peers?.local.label;
    const body = {
      installation: { id: this.holder.id, label },
      acceptPeers: this.policy.store.acceptsPeers(),
      peers: this.peers?.peers() ?? [],
      keys,
      sources,
      pool: [
        ...pool.map((key) => ({ ...key, holderLabel: label })),
        ...this.peers?.pool() ?? [],
      ],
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
    if (key && (key.allowed ?? [key]).some((ref) => !this.#hasKey(ref))) {
      throw new HarnessError("params", "Signing key is not in the pool");
    }
    this.policy.store.setPolicy(input.scope, key, tx);
  }

  #hasKey(ref: SigningKeyRef): boolean {
    if (ref.holderID === this.holder.id) return !!this.holder.volunteered(ref);
    return !!this.peers?.pool().some(({ holderID, fingerprint }) =>
      holderID === ref.holderID && fingerprint === ref.fingerprint
    );
  }

  pin(ref: SigningKeyRef): Uint8Array | undefined {
    if (ref.holderID === this.holder.id) {
      return this.holder.volunteered(ref)?.publicKey;
    }
    if (!this.peers) throw new Error(offlineHolder);
    return this.peers.pin(ref);
  }

  async sign(
    ref: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array> {
    if (ref.holderID === this.holder.id) {
      return await this.holder.sign(ref, data, flags);
    }
    if (!this.peers) throw new Error(offlineHolder);
    return await this.peers.sign(ref, data, flags);
  }

  #registerPeers(rpc: RpcRegistry, saved: () => { revision: number }): void {
    const store = this.policy.store;
    const save = (
      ctx: RpcContext,
      command: Extract<
        LocalCommand,
        { name: keyof SigningPeerCompletionCommands }
      >,
      write: (tx: StoreWrite) => void,
    ) =>
      ctx.execution?.localCommand
        ? ctx.execution.localCommand(command).then(saved)
        : this.#save(ctx, write);
    rpc.register("signing.peers.add", {
      execution: {
        ...localResultExecution(signingResource, changed, saved),
        durable: "signing.peers.add",
      },
      params: peerAddressParams,
      handler: (ctx, address) =>
        save(
          ctx,
          { name: "signing.peers.add", input: { address } },
          (tx) => store.addPeer(address, tx),
        ),
    });
    rpc.register("signing.peers.remove", {
      execution: {
        ...localResultExecution(signingResource, changed, saved),
        durable: "signing.peers.remove",
      },
      params: (p) => text(p, "id")!,
      handler: (ctx, id) =>
        save(
          ctx,
          { name: "signing.peers.remove", input: { id } },
          (tx) => store.removePeer(id, tx),
        ),
    });
    rpc.register("signing.peers.accept", {
      execution: {
        ...localResultExecution(signingResource, changed, saved),
        durable: "signing.peers.accept",
      },
      params: acceptParams,
      handler: (ctx, accept) =>
        save(
          ctx,
          { name: "signing.peers.accept", input: { accept } },
          (tx) => store.setAcceptsPeers(accept, tx),
        ),
    });
  }

  register(rpc: RpcRegistry): void {
    const saved = () => ({ revision: this.#publish().revision });
    if (this.peers) this.#registerPeers(rpc, saved);
    rpc.register("signing.state", {
      execution: readExecution(signingResource),
      params: () => null,
      handler: async (ctx) => {
        const ready = this.holder.refresh();
        await (ctx.execution?.wait?.(ready) ?? ready);
        this.peers?.publish();
        return this.#publish();
      },
    });
    rpc.register("signing.set", {
      execution: {
        ...localResultExecution(signingResource, changed, saved),
        durable: "signing.set",
      },
      params: setParams,
      handler: (ctx, input) => {
        if (!ctx.execution?.localCommand) {
          return this.#save(ctx, (tx) => this.#set(input, tx));
        }
        const key = input.key === "inherit" ? undefined : input.key;
        const copy = ({ holderID, fingerprint }: SigningKeyRef) => ({
          holderID,
          fingerprint,
        });
        const selection = key &&
          { ...copy(key), allowed: key.allowed?.map(copy) };
        const offered = key
          ? (key.allowed ?? [key]).filter((ref) =>
            ref.holderID !== this.holder.id && this.#hasKey(ref)
          ).map(copy)
          : [];
        return ctx.execution.localCommand({
          name: "signing.set",
          input: { scope: input.scope, selection, offered },
        }).then(saved, signingWriterRejection);
      },
    });
    rpc.register("signing.volunteer", {
      execution: {
        ...localResultExecution(signingResource, changed, saved),
        durable: "signing.volunteer",
      },
      params: volunteerParams,
      handler: (ctx, input) =>
        ctx.execution?.localCommand
          ? ctx.execution.localCommand({
            name: "signing.volunteer",
            input: this.holder.volunteerFacts(input),
          }).then(saved, signingWriterRejection)
          : this.#save(ctx, (tx) => this.holder.volunteer(input, tx)),
    });
  }
}
