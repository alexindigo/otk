// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";

export type RequestID = string | number;
type Frame = Record<string, unknown> & { id?: RequestID | null };

export type CodexHandler = {
  notification(method: string, params: unknown): void;
  /** Settles with the reply for this exact request. */
  request(id: RequestID, method: string, params: unknown): Promise<unknown>;
  /** A notification whose handler threw; its content is not repeated. */
  dropped(method: string): void;
};

// OTK's prompt upload budget plus base64 expansion.
const frameBytes = 96 * 1024 * 1024;
const encoder = new TextEncoder();

/** `detail` is native text for classification only: never log or show it. */
export class CodexError extends Error {
  constructor(readonly code: number, readonly detail = "") {
    super(`Codex request failed (${code})`);
  }
}

export function encodeFrame(frame: Frame, limit = frameBytes): Uint8Array {
  const bytes = encoder.encode(JSON.stringify(frame) + "\n");
  if (bytes.length > limit) throw new Error("Codex message too large");
  return bytes;
}

/** Codex omits the JSON-RPC version member, so nothing requires it here. */
function parseFrame(line: string): Frame {
  const value: unknown = parseJson(line);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Codex message");
  }
  return value as Frame;
}

export async function* readFrames(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  limit = frameBytes,
): AsyncGenerator<Frame, void, void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  function cancel() {
    void reader.cancel().catch(() => {});
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      let offset = 0;
      while (offset < value.length) {
        const end = value.indexOf(10, offset);
        const slice = value.subarray(offset, end < 0 ? value.length : end);
        bytes += slice.length;
        if (bytes >= limit) throw new Error("Codex message too large");
        chunks.push(decoder.decode(slice, { stream: end < 0 }));
        if (end < 0) break;
        const line = chunks.join("").trim();
        chunks.length = 0;
        bytes = 0;
        offset = end + 1;
        // Anything that is not an object is stray process output.
        if (line.startsWith("{")) yield parseFrame(line);
      }
    }
    if (bytes) throw new Error("Truncated Codex message");
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** One child's message stream. Cancelling a call never affects the child. */
export class CodexPeer {
  readonly #life = new AbortController();
  readonly #pending = new Map<RequestID, PromiseWithResolvers<unknown>>();
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly done: Promise<void>;
  #next = 0;
  #replies = 0;

  constructor(
    stdout: ReadableStream<Uint8Array>,
    stdin: WritableStream<Uint8Array>,
    readonly handler: CodexHandler,
  ) {
    this.#writer = stdin.getWriter();
    this.done = this.#read(stdout);
  }

  /** Replies received so far, including native refusals. */
  get replies(): number {
    return this.#replies;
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

  notify(method: string): Promise<void> {
    return this.#send({ method });
  }

  async close(): Promise<void> {
    this.#retire(new Error("Codex connection closed"));
    await this.done;
  }

  #retire(reason: Error) {
    if (this.#life.signal.aborted) return;
    this.#life.abort(reason);
    for (const pending of this.#pending.values()) pending.reject(reason);
  }

  async #send(frame: Frame): Promise<void> {
    this.#life.signal.throwIfAborted();
    await this.#writer.write(encodeFrame(frame));
  }

  async #read(stdout: ReadableStream<Uint8Array>): Promise<void> {
    try {
      for await (const frame of readFrames(stdout, this.#life.signal)) {
        this.#route(frame);
      }
    } catch {
      // A malformed or closed stream retires this connection.
    } finally {
      this.#retire(new Error("Codex disconnected"));
      // The abort can wait on a write the dead child never reads.
      void this.#writer.abort().catch(() => {});
    }
  }

  #route({ id, method, params, result, error }: Frame) {
    if (typeof method === "string") {
      if (typeof id === "number" || typeof id === "string") {
        void this.#answer(id, method, params).catch(() => {
          this.#retire(new Error("Codex reply failed"));
        });
      } else {
        try {
          this.handler.notification(method, params);
        } catch {
          this.handler.dropped(method);
        }
      }
      return;
    }
    if (typeof id !== "number") return;
    this.#replies++;
    const pending = this.#pending.get(id);
    if (!pending) return;
    if (error && typeof error === "object") {
      const { code, message } = error as { code?: unknown; message?: unknown };
      pending.reject(
        new CodexError(
          typeof code === "number" ? code : -32603,
          typeof message === "string" ? message : "",
        ),
      );
    } else pending.resolve(result);
  }

  async #answer(id: RequestID, method: string, params: unknown) {
    let frame: Frame;
    try {
      frame = { id, result: await this.handler.request(id, method, params) };
    } catch (error) {
      frame = {
        id,
        error: {
          code: error instanceof CodexError ? error.code : -32603,
          message: "OTK did not accept the request",
        },
      };
    }
    if (!this.#life.signal.aborted) await this.#send(frame);
  }
}
