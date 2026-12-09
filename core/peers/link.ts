// SPDX-License-Identifier: LGPL-3.0-only
import {
  decodePeerMessage,
  type PeerHello,
  type PeerMessage,
  type PeerOffer,
  type SigningKeyRef,
} from "@otk/protocol";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { fingerprint, signingKeyType } from "@otk/signing";
import type { PeerStream } from "./transport.ts";

export const offlineHolder = "signing key holder offline";

type Result = Extract<PeerMessage, { t: "signature" }>;
type Sign = Extract<PeerMessage, { t: "sign" }>;
type Key = PeerOffer & { bytes: Uint8Array };

async function readOffers(offers: PeerOffer[]): Promise<Map<string, Key>> {
  const keys = new Map<string, Key>();
  for (const offer of offers) {
    const bytes = decodeBase64(offer.publicKey);
    signingKeyType(bytes);
    if (
      keys.has(offer.fingerprint) ||
      await fingerprint(bytes) !== offer.fingerprint
    ) {
      throw new Error("Invalid signing key offer");
    }
    keys.set(offer.fingerprint, { ...offer, bytes });
  }
  return keys;
}

interface LinkPorts {
  local: PeerHello;
  hello(peer: PeerHello): boolean | Promise<boolean>;
  offered(): void;
  lost(): void;
  sign(
    key: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array>;
}

interface Pending {
  resolve(signature: Uint8Array): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** A transport-independent signing conversation. It never retries a sign. */
export class PeerLink {
  #keys = new Map<string, Key>();
  #pending = new Map<string, Pending>();
  #serving = new Map<string, Promise<void>>();
  #closed = false;
  #remote?: PeerHello;
  #pong?: string;

  constructor(readonly stream: PeerStream, readonly ports: LinkPorts) {}

  get closed(): boolean {
    return this.#closed || this.stream.closed.aborted;
  }

  offers(): Iterable<Key> {
    return this.#keys.values();
  }

  key(fingerprint: string): Uint8Array | undefined {
    return this.#keys.get(fingerprint)?.bytes;
  }

  publish(keys: PeerOffer[]): void {
    this.#send({ t: "offers", keys });
  }

  #send(message: PeerMessage): boolean {
    if (this.#closed) return false;
    try {
      this.stream.send(JSON.stringify(message));
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  sign(
    key: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array> {
    if (this.#closed || this.#remote?.id !== key.holderID) {
      return Promise.reject(new Error(offlineHolder));
    }
    if (!this.key(key.fingerprint)) {
      return Promise.reject(
        new Error("Selected OTK signing key is no longer volunteered"),
      );
    }
    const id = crypto.randomUUID();
    const request = (
      resolve: Pending["resolve"],
      reject: Pending["reject"],
    ) => {
      const expired = () => {
        this.#pending.delete(id);
        reject(new Error("Signing peer response timed out"));
      };
      const timer = setTimeout(expired, 25_000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ t: "sign", id, key, data: encodeBase64(data), flags });
    };
    return new Promise(request);
  }

  #settle(message: Result): void {
    const pending = this.#pending.get(message.id);
    if (!pending) return; // Timed-out or unrelated replies cannot complete another request.
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.signature === null) {
      pending.reject(new Error("Signing peer refused the request"));
    } else pending.resolve(decodeBase64(message.signature));
  }

  async #answer(message: Sign): Promise<void> {
    let signature: string | null = null;
    try {
      if (message.key.holderID === this.ports.local.id) {
        signature = encodeBase64(
          await this.ports.sign(
            message.key,
            decodeBase64(message.data),
            message.flags,
          ),
        );
      }
    } catch {
      // Do not expose local agent diagnostics or retry the operation.
    }
    this.#send({ t: "signature", id: message.id, signature });
  }

  #serve(message: Sign): void {
    if (this.#serving.has(message.id)) {
      throw new Error("Duplicate in-flight signing request");
    }
    const answer = this.#answer(message);
    this.#serving.set(message.id, answer);
    const answered = () => this.#serving.delete(message.id);
    answer.then(answered);
  }

  async #receive(message: PeerMessage): Promise<void> {
    if (!this.#remote) {
      if (message.t !== "hello" || message.id === this.ports.local.id) {
        throw new Error("Expected hello from another signing installation");
      }
      this.#remote = message;
      if (!await this.ports.hello(message)) this.close();
      return;
    }
    switch (message.t) {
      case "hello":
        throw new Error("Repeated signing peer hello");
      case "offers": {
        const keys = await readOffers(message.keys);
        if (!this.#closed) {
          this.#keys = keys;
          this.ports.offered();
        }
        break;
      }
      case "ping":
        this.#send({ t: "pong", id: message.id });
        break;
      case "pong":
        if (this.#pong === message.id) this.#pong = undefined;
        break;
      case "sign":
        this.#serve(message);
        break;
      case "signature":
        this.#settle(message);
        break;
    }
  }

  #heartbeat(): void {
    if (!this.#remote || this.#pong) this.close();
    else {
      const id = crypto.randomUUID();
      this.#pong = id;
      this.#send({ t: "ping", id });
    }
  }

  async run(heartbeat = 10_000): Promise<void> {
    const tick = () => this.#heartbeat();
    const clock = setInterval(tick, heartbeat);
    try {
      this.#send(this.ports.local);
      while (!this.#closed) {
        const text = await this.stream.receive();
        if (text === undefined || this.#closed) break;
        await this.#receive(decodePeerMessage(text));
      }
    } catch {
      // A malformed peer or failed carrier loses just this link.
    } finally {
      clearInterval(clock);
      this.close();
      await Promise.all(this.#serving.values());
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.stream.close();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(offlineHolder));
    }
    this.#pending.clear();
    this.ports.lost();
  }
}
