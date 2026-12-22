// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";

type ID = string | number;
type Frame = Record<string, unknown> & { id?: ID | null };
export type AcpHandler = {
  notification(method: string, params: unknown): void;
  request(method: string, params: unknown): Promise<unknown>;
  stray?(line: string): void;
  dropped?(method: string): void;
};

// Same envelope maximum as OTK's prompt upload budget, plus base64 expansion.
const frameBytes = 96 * 1024 * 1024;
const encoder = new TextEncoder();

export class AcpError extends Error {
  constructor(readonly code: number, readonly kind?: "sign-in") {
    // Native message and data may contain credentials or prompt text.
    super(`ACP request failed (${code})`);
  }
}

function errorKind(code: number, message: unknown): AcpError["kind"] {
  if (
    code === -32603 && typeof message === "string" &&
    message.startsWith("No browser is available here")
  ) return "sign-in";
}

export function encodeFrame(frame: Frame): Uint8Array {
  const bytes = encoder.encode(JSON.stringify(frame) + "\n");
  if (bytes.length > frameBytes) throw new Error("ACP frame too large");
  return bytes;
}

function parseFrame(value: string): Frame {
  const parsed: unknown = parseJson(value);
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
    Reflect.get(parsed, "jsonrpc") !== "2.0"
  ) {
    throw new Error("Invalid ACP frame");
  }
  return parsed as Frame;
}

export async function* readFrames(
  stream: ReadableStream<Uint8Array>,
  limit = frameBytes,
  signal?: AbortSignal,
  stray?: AcpHandler["stray"],
): AsyncGenerator<Frame, void, void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  function cancel() {
    void reader.cancel().catch(() => {});
  }
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      let offset = 0;
      while (offset < value.length) {
        const end = value.indexOf(10, offset);
        const slice = value.subarray(offset, end < 0 ? value.length : end);
        bytes += slice.length;
        if (bytes >= limit) throw new Error("ACP frame too large");
        chunks.push(decoder.decode(slice, { stream: end < 0 }));
        if (end < 0) break;
        const line = chunks.join("");
        chunks.length = 0;
        bytes = 0;
        offset = end + 1;
        const first = line.trimStart()[0];
        if (first === undefined) continue;
        if (first === "{" || first === "[") yield parseFrame(line);
        else stray?.(line);
      }
    }
    if (bytes) throw new Error("Truncated ACP frame");
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class AcpPeer {
  readonly #life = new AbortController();
  readonly #pending = new Map<number, PromiseWithResolvers<unknown>>();
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly done: Promise<void>;
  #next = 0;

  constructor(
    stream: ReadableStream<Uint8Array>,
    writable: WritableStream<Uint8Array>,
    readonly handler: AcpHandler,
  ) {
    this.#writer = writable.getWriter();
    this.done = this.#read(stream);
  }

  async call(
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.#life.signal.throwIfAborted();
    signal?.throwIfAborted();
    const id = ++this.#next;
    const pending = Promise.withResolvers<unknown>();
    this.#pending.set(id, pending);
    function cancel() {
      pending.reject(signal?.reason);
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      void this.#send({ id, method, params }).catch(pending.reject);
      return await pending.promise;
    } finally {
      this.#pending.delete(id);
      signal?.removeEventListener("abort", cancel);
    }
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.#send({ method, params });
  }

  async close(): Promise<void> {
    this.#retire(new Error("ACP peer closed"));
    await this.done;
  }

  #retire(reason: Error): void {
    if (this.#life.signal.aborted) return;
    this.#life.abort(reason);
    for (const pending of this.#pending.values()) pending.reject(reason);
  }

  async #send(frame: Frame): Promise<void> {
    this.#life.signal.throwIfAborted();
    await this.#writer.write(encodeFrame({ jsonrpc: "2.0", ...frame }));
  }

  async #read(stream: ReadableStream<Uint8Array>): Promise<void> {
    try {
      for await (
        const value of readFrames(
          stream,
          frameBytes,
          this.#life.signal,
          (line) => this.handler.stray?.(line),
        )
      ) {
        this.#life.signal.throwIfAborted();
        this.#route(value);
      }
    } catch {
      /* Malformed or closed stream retires this generation. */
    } finally {
      this.#retire(new Error("ACP peer disconnected"));
      // Writable abort can wait on an in-flight write. Do not hold the owner
      // from terminating the child that owns the other end of that write.
      void this.#writer.abort().catch(() => {});
    }
  }

  #route({ id, method, params, result, error }: Frame): void {
    if (typeof method === "string") {
      if (id === undefined) {
        try {
          this.handler.notification(method, params);
        } catch {
          this.handler.dropped?.(method);
        }
      } else if (typeof id === "number" || typeof id === "string") {
        void this.#answer(id, method, params).catch(() => {
          this.#retire(new Error("ACP peer reply failed"));
        });
      }
      return;
    }
    const pending = typeof id === "number" ? this.#pending.get(id) : undefined;
    if (!pending) return;
    if (
      error && typeof error === "object" &&
      Number.isInteger(Reflect.get(error, "code"))
    ) {
      const code = Reflect.get(error, "code");
      pending.reject(
        new AcpError(code, errorKind(code, Reflect.get(error, "message"))),
      );
    } else if (result !== undefined && error === undefined) {
      pending.resolve(result);
    } else pending.reject(new Error("Invalid ACP reply"));
  }

  async #answer(id: ID, method: string, params: unknown): Promise<void> {
    let frame: Frame;
    try {
      frame = { id, result: await this.handler.request(method, params) };
    } catch (error) {
      frame = {
        id,
        error: {
          code: error instanceof AcpError ? error.code : -32603,
          message: "ACP client request failed",
        },
      };
    }
    if (!this.#life.signal.aborted) await this.#send(frame);
  }
}
