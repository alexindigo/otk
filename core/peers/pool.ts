// SPDX-License-Identifier: LGPL-3.0-only
import {
  type PeerHello,
  type PeerOffer,
  peerVersion,
  type SigningKeyRef,
  type SigningPeer,
  type SigningPoolEntry,
} from "@otk/protocol";
import type { SigningStore } from "@otk/store";
import type { SigningPeerWrites } from "../storage/signing-commands.ts";
import { offlineHolder, PeerLink } from "./link.ts";
import type { PeerStream, PeerTransport } from "./transport.ts";

interface PeerLocal {
  id: string;
  label: string;
  offers(): PeerOffer[];
  refresh(): Promise<void>;
  sign(
    key: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array>;
}

interface Session {
  link: PeerLink;
  address?: string;
  done: Promise<void>;
}

interface Dial {
  cancel: AbortController;
  done: Promise<void>;
}

/** If both sides enrolled, the lexically smaller ID's outbound link wins. */
function replaceLink(
  local: string,
  remote: string,
  old: Session,
  next: Session,
): boolean {
  return !!old.address !== !!next.address &&
    !!next.address === (local < remote);
}

function retryDelay(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 30_000);
}

function waitToDial(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(function waiting(resolve) {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}

/** Server-owned direct peer links, with no transport or agent protocol knowledge. */
export class SigningPeers {
  readonly local: PeerHello;
  #sessions = new Set<Session>();
  #connected = new Map<string, Session>();
  #dialers = new Map<string, Dial>();
  #disconnects = new Set<Promise<void>>();
  #offers = new Map<string, PeerOffer[]>();
  #listeners = new Set<() => void>();
  #allow?: () => void;
  #unwatch?: () => void;
  #refreshing?: Promise<void>;
  #closing?: Promise<void>;
  #published?: string;

  constructor(
    readonly store: SigningStore,
    readonly transport: PeerTransport,
    readonly holder: PeerLocal,
    readonly writes?: SigningPeerWrites,
  ) {
    this.local = {
      t: "hello",
      version: peerVersion,
      id: holder.id,
      label: holder.label,
    };
  }

  start(): void {
    if (this.#unwatch || this.#closing) return;
    const update = () => this.#sync();
    this.#unwatch = this.store.listen(update);
    this.#sync();
  }

  listen(listener: () => void): () => void {
    this.#listeners.add(listener);
    const release = () => {
      this.#listeners.delete(listener);
    };
    return release;
  }

  #emit(): void {
    if (this.#closing) return;
    for (const listener of this.#listeners) listener();
  }

  peers(): SigningPeer[] {
    return this.store.peers().map((row) => ({
      ...row,
      online: this.#connected.has(row.id),
    }));
  }

  pool(): SigningPoolEntry[] {
    const pool: SigningPoolEntry[] = [];
    for (const { id, label, online } of this.peers()) {
      const active = this.#connected.get(id)?.link;
      for (const offer of this.#offers.get(id) ?? []) {
        pool.push({
          ...offer,
          holderID: id,
          holderLabel: label,
          online: online && !!active?.key(offer.fingerprint) && offer.online,
        });
      }
    }
    return pool;
  }

  #link(id: string): PeerLink {
    const link = this.#connected.get(id)?.link;
    if (this.#closing || !link) throw new Error(offlineHolder);
    return link;
  }

  pin(ref: SigningKeyRef): Uint8Array | undefined {
    return this.#link(ref.holderID).key(ref.fingerprint);
  }

  async sign(
    ref: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array> {
    return await this.#link(ref.holderID).sign(ref, data, flags);
  }

  publish(): void {
    if (this.#closing) return;
    const keys = this.holder.offers();
    const serialized = JSON.stringify(keys);
    if (this.#published === serialized) return;
    this.#published = serialized;
    for (const { link } of this.#connected.values()) link.publish(keys);
  }

  #sync(): void {
    if (this.#closing) return;
    const rows = this.store.peers();
    const addresses = new Set(
      rows.flatMap(({ address }) => address ? [address] : []),
    );
    if (addresses.size || this.store.acceptsPeers()) {
      const incoming = (stream: PeerStream) => {
        if (this.#closing || !this.#allow) stream.close();
        else this.#open(stream);
      };
      this.#allow ??= this.transport.accept(incoming);
    } else if (this.#allow) {
      this.#allow();
      this.#allow = undefined;
      for (const { link, address } of this.#sessions) {
        if (!address) link.close();
      }
    }
    for (const [address, dial] of this.#dialers) {
      if (!addresses.has(address)) dial.cancel.abort();
    }
    for (const { link, address } of this.#sessions) {
      if (address && !addresses.has(address)) link.close();
    }
    const ids = new Set(rows.map(({ id }) => id));
    for (const [id, session] of this.#connected) {
      if (!ids.has(id)) session.link.close();
    }
    for (const id of this.#offers.keys()) {
      if (!ids.has(id)) this.#offers.delete(id);
    }
    for (const { id, address } of rows) {
      if (address && !this.#connected.has(id) && !this.#dialers.has(address)) {
        this.#dial(address);
      }
    }
    this.publish();
    this.#emit();
  }

  #open(stream: PeerStream, address?: string): Session {
    let id: string | undefined;
    const live = () =>
      !this.#closing && !link.closed && (!!address || !!this.#allow);
    const activate = (peer: PeerHello, accepted: boolean) => {
      if (
        !accepted || !live() ||
        !this.store.peers().some((row) =>
          row.id === peer.id && (!address || row.address === address)
        )
      ) return false;
      const old = this.#connected.get(peer.id);
      if (old && !replaceLink(this.local.id, peer.id, old, session)) {
        if (!old.link.closed) return false;
      }
      id = peer.id;
      this.#connected.set(id, session);
      old?.link.close();
      link.publish(this.holder.offers());
      this.#emit();
      this.#refresh();
      return true;
    };
    const hello = (peer: PeerHello) => {
      if (!live()) return false;
      // Learn a manually entered address even if the matching incoming link wins.
      return this.writes
        ? this.writes.enroll({ id: peer.id, label: peer.label, address }).then(
          (accepted) => activate(peer, accepted),
        )
        : activate(peer, this.store.seePeer(peer.id, peer.label, address));
    };
    const offered = () => {
      if (!id || this.#connected.get(id) !== session) return;
      const offers = Array.from(
        link.offers(),
        function wire({ bytes: _bytes, ...offer }) {
          return offer;
        },
      );
      this.#offers.set(id, offers);
      this.#emit();
    };
    const lost = () => {
      if (!id || this.#connected.get(id) !== session) return;
      this.#connected.delete(id);
      if (this.#closing) return;
      this.#disconnect(id);
      this.#sync();
    };
    const link = new PeerLink(stream, {
      local: this.local,
      hello,
      offered,
      lost,
      sign: (key, data, flags) => this.holder.sign(key, data, flags),
    });
    const session: Session = { link, address, done: Promise.resolve() };
    this.#sessions.add(session);
    const forget = () => {
      this.#sessions.delete(session);
    };
    session.done = link.run().finally(forget);
    return session;
  }

  #disconnect(id: string): void {
    const row = this.store.peers().find((row) => row.id === id);
    if (!row) return;
    if (!this.writes) {
      this.store.seePeer(id, row.label, undefined);
      return;
    }
    const pending = this.writes.disconnect(id);
    this.#disconnects.add(pending);
    // Storage failures are owned by the durable write port. Never retry a touch.
    const settled = () => this.#disconnects.delete(pending);
    void pending.then(settled, settled);
  }

  #refresh(): void {
    if (
      this.#closing || this.#refreshing ||
      !this.holder.offers().some(({ online }) => !online)
    ) return;
    const done = () => {
      this.#refreshing = undefined;
      if (!this.#closing) this.publish();
    };
    this.#refreshing = this.holder.refresh().then(done, done);
  }

  #dial(address: string): void {
    const cancel = new AbortController();
    const finished = () => {
      this.#dialers.delete(address);
      if (!this.#closing) this.#sync();
    };
    const done = this.#redial(address, cancel.signal).finally(finished);
    this.#dialers.set(address, { cancel, done });
  }

  async #redial(address: string, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted && !this.#closing) {
      const record = this.store.peers().find((row) => row.address === address);
      if (!record || this.#connected.has(record.id)) return;
      try {
        const stream = await this.transport.dial(
          address,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        );
        if (signal.aborted || this.#closing) {
          stream.close();
          return;
        }
        const session = this.#open(stream, address);
        await session.done;
        if (
          this.store.peers().some((row) =>
            row.address === address && row.lastSeen !== record.lastSeen
          )
        ) attempt = 0;
      } catch {
        // Failed dials back off. Sign requests are scoped to the failed link.
      }
      await waitToDial(retryDelay(attempt++), signal);
    }
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    const dispose = async () => {
      this.#unwatch?.();
      this.#allow?.();
      this.#allow = undefined;
      const dials = [...this.#dialers.values()];
      const sessions = [...this.#sessions];
      for (const { cancel } of dials) cancel.abort();
      for (const { link } of sessions) link.close();
      await Promise.allSettled([
        ...dials.map(({ done }) => done),
        ...sessions.map(({ done }) => done),
        ...this.#disconnects,
        this.#refreshing,
      ]);
      this.#listeners.clear();
    };
    this.#closing = Promise.resolve().then(dispose);
    return this.#closing;
  }
}
