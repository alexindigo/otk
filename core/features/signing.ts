// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  ServerFrame,
  SigningFrame,
  SigningKeyRef,
  SigningScope,
  SigningSelection,
  SigningSet,
  SigningSshHost,
  SigningSshHostRemove,
  SigningVolunteer,
} from "@otk/protocol";
import type { RestrictedAgentPurpose } from "@otk/signing";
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

function receiptValue(value: unknown): true {
  if (value !== true) throw new TypeError("Invalid signing change receipt");
  return true;
}
const changed = metadataReceipt("signing-changed", receiptValue);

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

function sshHostText(
  p: Record<string, unknown>,
  field: "alias" | "hostname" | "user",
  limit: number,
  pattern: RegExp,
): string {
  const value = text(p, field)!.replace(/^ +| +$/g, "");
  if (value.length > limit || !pattern.test(value)) {
    throw new HarnessError("params", `Invalid SSH host ${field}`);
  }
  return value;
}

const sshHostName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function sshHostRemoveParams(p: Record<string, unknown>): SigningSshHostRemove {
  return { alias: sshHostText(p, "alias", 128, sshHostName) };
}

function validateSshHostInput(p: Record<string, unknown>): SigningSshHost {
  const { alias } = sshHostRemoveParams(p);
  const hostname = sshHostText(p, "hostname", 253, sshHostName);
  const user = sshHostText(p, "user", 64, /^(?!-)[A-Za-z0-9._-]+$/);
  const port = p.port === undefined ? 22 : p.port;
  if (
    typeof port !== "number" || !Number.isInteger(port) || port < 1 ||
    port > 65535
  ) {
    throw new HarnessError(
      "params",
      "SSH host port must be an integer from 1 to 65535",
    );
  }
  const fingerprint = text(p, "fingerprint")!;
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) {
    throw new HarnessError("params", "Invalid SSH host key fingerprint");
  }
  return { alias, hostname, user, port, fingerprint };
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
      sshHosts: this.policy.store.sshHosts(),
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

  sshHost(alias: string): SigningSshHost | undefined {
    return this.policy.store.sshHost(alias);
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
    purpose: RestrictedAgentPurpose = "sshsig",
  ): Promise<Uint8Array> {
    if (ref.holderID === this.holder.id) {
      return await this.holder.sign(ref, data, flags, purpose);
    }
    if (purpose === "ssh-userauth") {
      throw new Error(
        "SSH transport auth requires a key held on this OTK instance",
      );
    }
    if (!this.peers) throw new Error(offlineHolder);
    return await this.peers.sign(ref, data, flags);
  }

  #registerPeers(rpc: RpcRegistry, saved: () => { revision: number }): void {
    const store = this.policy.store;
    rpc.register("signing.peers.add", {
      execution: localResultExecution(signingResource, changed, saved),
      params: peerAddressParams,
      handler: (ctx, address) =>
        this.#save(ctx, (tx) => store.addPeer(address, tx)),
    });
    rpc.register("signing.peers.remove", {
      execution: localResultExecution(signingResource, changed, saved),
      params: (p) => text(p, "id")!,
      handler: (ctx, id) => this.#save(ctx, (tx) => store.removePeer(id, tx)),
    });
    rpc.register("signing.peers.accept", {
      execution: localResultExecution(signingResource, changed, saved),
      params: acceptParams,
      handler: (ctx, accept) =>
        this.#save(ctx, (tx) => store.setAcceptsPeers(accept, tx)),
    });
  }

  #registerSshHosts(rpc: RpcRegistry, saved: () => { revision: number }): void {
    const store = this.policy.store;
    rpc.register("signing.sshHosts.upsert", {
      execution: localResultExecution(signingResource, changed, saved),
      params: validateSshHostInput,
      handler: (ctx, host) =>
        this.#save(ctx, (tx) => {
          if (
            !this.holder.volunteered({
              holderID: this.holder.id,
              fingerprint: host.fingerprint,
            })
          ) {
            throw new HarnessError(
              "params",
              "SSH host key must be volunteered by this OTK",
            );
          }
          store.upsertSshHost(host, tx);
        }),
    });
    rpc.register("signing.sshHosts.remove", {
      execution: localResultExecution(signingResource, changed, saved),
      params: sshHostRemoveParams,
      handler: (ctx, { alias }) =>
        this.#save(ctx, (tx) => store.removeSshHost(alias, tx)),
    });
  }

  register(rpc: RpcRegistry): void {
    const saved = () => ({ revision: this.#publish().revision });
    if (this.peers) this.#registerPeers(rpc, saved);
    this.#registerSshHosts(rpc, saved);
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
