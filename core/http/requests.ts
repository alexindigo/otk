// SPDX-License-Identifier: LGPL-3.0-only
import { requestFingerprint, requestRef } from "@otk/protocol";
import type { RequestEvent, RequestRef } from "@otk/protocol";
import { RequestCoordinator } from "../requests/coordinator.ts";
import type {
  CoordinatorOptions,
  RequestRecipient,
} from "../requests/coordinator.ts";
import { VolatileRequests } from "../requests/volatile.ts";

interface Secret {
  hash: string;
  expires: number;
  principal: string;
  ref: RequestRef;
}
export interface HttpRequestOptions
  extends Omit<CoordinatorOptions, "receipts" | "bootstrap" | "fingerprint"> {
  /** Cookie-bearing terminal deliveries wait before response headers are sent. */
  resultHeaders?: (
    ref: RequestRef,
    event: Extract<RequestEvent, { t: "request.result" }>,
    origin: string,
  ) => HeadersInit | undefined;
}
const identity = (origin: string, ref: RequestRef) =>
  JSON.stringify([origin, ref.clientID, ref.key]);
const headers = {
  "Cache-Control": "no-store",
  "Content-Type": "application/x-ndjson",
};
export class HttpRequestAdapter {
  readonly coordinator: RequestCoordinator;
  #secrets = new Map<string, Secret>();
  #sweep?: MapIterator<[string, Secret]>;
  #receipts: VolatileRequests;
  #shutdown = new AbortController();
  constructor(readonly options: HttpRequestOptions) {
    const now = (options.clock ?? Date.now)();
    this.#receipts = new VolatileRequests(now + options.policy.windowms);
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const hmac = crypto.subtle.importKey(
      "raw",
      secret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    this.coordinator = new RequestCoordinator({
      ...options,
      receipts: this.#receipts,
      bootstrap: true,
      fingerprint: async (canonical) => {
        const bytes = await crypto.subtle.sign(
          "HMAC",
          await hmac,
          new TextEncoder().encode(canonical),
        );
        return Array.from(
          new Uint8Array(bytes),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join("");
      },
    });
  }
  start(): Promise<void> {
    return this.coordinator.start();
  }
  stop(): Promise<void> {
    this.#shutdown.abort();
    this.#secrets.clear();
    return this.coordinator.stop();
  }
  #recipient(
    signal: AbortSignal,
    send: (event: RequestEvent) => void,
    abort: (cause: unknown) => void,
  ): { recipient: RequestRecipient; close(): void } {
    signal.throwIfAborted();
    const controller = new AbortController(), releases = new Set<() => void>();
    const close = () => {
      if (controller.signal.aborted) return;
      signal.removeEventListener("abort", disconnected);
      controller.abort(signal.reason);
      this.coordinator.detach(recipient);
      for (const release of releases) {
        try {
          release();
        } catch (cause) {
          this.options.diagnostic?.(crypto.randomUUID(), cause);
        }
      }
      releases.clear();
    };
    const disconnected = () => {
      close();
      abort(signal.reason);
    };
    const recipient: RequestRecipient = {
      send,
      lease: {
        // HTTP exchanges have separate lifetimes; an origin (or cookie)
        // cannot establish that two exchanges are the same connection.
        id: crypto.randomUUID(),
        signal: controller.signal,
        defer(release) {
          if (controller.signal.aborted) release();
          else releases.add(release);
          return () => {
            releases.delete(release);
          };
        },
      },
    };
    signal.addEventListener("abort", disconnected, { once: true });
    return { recipient, close };
  }
  #signal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([signal, this.#shutdown.signal])
      : this.#shutdown.signal;
  }
  async #authorized(
    ref: RequestRef,
    secret: string,
    origin: string,
  ): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/i.test(secret)) return false;
    const receipt = this.#secrets.get(identity(origin, ref));
    return !!receipt &&
      (!this.#expired(receipt, (this.options.clock ?? Date.now)())) &&
      receipt.hash === await requestFingerprint(secret);
  }
  #expired(receipt: Secret, now: number): boolean {
    if (receipt.expires > now) return false;
    const record = this.#receipts.get({
      principal: receipt.principal,
      client_id: receipt.ref.clientID,
      intent_key: receipt.ref.key,
    });
    return !record ||
      ["succeeded", "failed", "released"].includes(record.state);
  }
  #sweepSecrets(now: number): void {
    const entries = this.#sweep ??= this.#secrets.entries();
    for (let n = 0; n < this.options.policy.sweepbatch; n++) {
      const next = entries.next();
      if (next.done) {
        this.#sweep = undefined;
        break;
      }
      const [key, value] = next.value;
      if (this.#expired(value, now)) this.#secrets.delete(key);
    }
  }
  async admit(
    method: string,
    inputRef: RequestRef,
    input: unknown,
    secret: string,
    origin: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const ref = requestRef(inputRef, true);
    if (!/^[a-f0-9]{64}$/i.test(secret)) {
      return new Response(null, { status: 403, headers });
    }
    const connected = this.#signal(signal);
    connected.throwIfAborted();
    const id = identity(origin, ref);
    const hash = await requestFingerprint(secret);
    connected.throwIfAborted();
    const previous = this.#secrets.get(id);
    if (previous && previous.hash !== hash) {
      return new Response(null, { status: 403, headers });
    }
    const now = (this.options.clock ?? Date.now)();
    if (!previous) {
      this.#sweepSecrets(now);
      this.#secrets.set(id, {
        hash,
        principal: origin,
        ref,
        expires: now + this.options.policy.windowms +
          this.options.policy.retentionms,
      });
    }
    if (ref.window === "bootstrap") {
      this.#receipts.renewBootstrap(now, this.options.policy.windowms);
    }
    const first = Promise.withResolvers<RequestEvent>();
    const lease = this.#recipient(connected, (event) => {
      if (event.t === "request.accepted" || event.t === "request.rejected") {
        first.resolve(event);
      }
      if (event.t === "request.result" || event.t === "request.rejected") {
        lease.close();
      }
    }, first.reject);
    try {
      const [event] = await Promise.all([
        first.promise,
        this.coordinator.accept(origin, {
          t: "request",
          ref,
          method,
          params: input,
        }, lease.recipient),
      ]);
      // A queued POST stays attached through execution; its 202 is not a
      // cancellation or a transfer of ownership to the receipt event stream.
      return Response.json(event, {
        status: event.t === "request.rejected" ? 400 : 202,
        headers,
      });
    } catch (cause) {
      lease.close();
      throw cause;
    }
  }
  async events(
    inputRef: RequestRef,
    after: number,
    secret: string,
    origin: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const ref = requestRef(inputRef, true);
    if (
      !Number.isSafeInteger(after) || after < 0 ||
      !await this.#authorized(ref, secret, origin)
    ) {
      return Response.json({
        t: "request.rejected",
        ref,
        error: {
          code: "request.receipt-reset",
          retry: "none",
          diagnosticID: crypto.randomUUID(),
        },
      }, { status: 403, headers });
    }
    const connected = this.#signal(signal);
    connected.throwIfAborted();
    const resume = (recipient: RequestRecipient) =>
      this.coordinator.accept(origin, {
        t: "request.resume",
        items: [{ ref, after }],
      }, recipient);
    if (this.options.resultHeaders) {
      const terminal = Promise.withResolvers<RequestEvent>();
      const lease = this.#recipient(connected, (event) => {
        if (event.t === "request.result" || event.t === "request.rejected") {
          terminal.resolve(event);
        }
      }, terminal.reject);
      const [event] = await Promise.all([
        terminal.promise,
        resume(lease.recipient),
      ]).finally(lease.close);
      const record = this.#receipts.get({
        principal: origin,
        client_id: ref.clientID,
        intent_key: ref.key,
      });
      const snapshot = event.t === "request.result" && record
        ? JSON.stringify({
          t: "request.accepted",
          ref,
          seq: event.seq,
          acceptedAt: record.accepted_at,
          retentionUntil: record.retention_until,
          replayed: true,
        }) + "\n"
        : "";
      return new Response(snapshot + JSON.stringify(event) + "\n", {
        headers: {
          ...headers,
          ...Object.fromEntries(
            new Headers(
              event.t === "request.result" && event.outcome.ok
                ? this.options.resultHeaders(ref, event, origin)
                : undefined,
            ),
          ),
        },
      });
    }
    const encoder = new TextEncoder();
    let close: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const lease = this.#recipient(connected, (event) => {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
          if (event.t === "request.result" || event.t === "request.rejected") {
            controller.close();
            close();
          }
        }, (cause) => controller.error(cause));
        close = lease.close;
        void resume(lease.recipient).catch((cause) => {
          close();
          controller.error(cause);
        });
      },
      cancel: () => close(),
    });
    return new Response(stream, { headers });
  }
}
