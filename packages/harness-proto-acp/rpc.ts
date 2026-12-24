// SPDX-License-Identifier: LGPL-3.0-only
import { type PipedProcess, settledOrAborted } from "@otk/harness-local";
import { parseJson, parseJsonRecord } from "@otk/json";

export type Row = Record<string, unknown>;
type ID = string | number;
const encoder = new TextEncoder();

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function requiredText(value: unknown): string {
  const result = text(value);
  if (!result) throw new TypeError("Missing ACP identifier");
  return result;
}

export function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map((item) => parseJsonRecord(item)) : [];
}

export class RpcError extends Error {
  constructor(readonly code: number, readonly signIn = code === -32000) {
    super(`ACP request failed (${code})`);
  }
}

/** Settles like `work`, or rejects once the signal aborts; `work` itself goes on. */
export async function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type Responder = (result: Row) => Promise<void>;

export interface RpcHandlers {
  notification(method: string, params: Row): void;
  request(method: string, params: Row, respond: Responder): boolean;
  stray(line: string): void;
  /** While this is pending no frame is read, unless something expedites it. */
  ready?(): Promise<void> | undefined;
}

export class RpcPeer {
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #lifetime = new AbortController();
  readonly #pending = new Map<number, PromiseWithResolvers<Row>>();
  readonly done: Promise<void>;
  readonly #expedited = new Set<Promise<unknown>>();
  #urgent = Promise.withResolvers<void>();
  #next = 0;
  #stopped?: Promise<void>;

  constructor(readonly pipe: PipedProcess, readonly handlers: RpcHandlers) {
    this.#writer = pipe.stdin.getWriter();
    this.done = this.#listen();
    if (pipe.stderr) {
      void pipe.stderr.pipeTo(new WritableStream(), {
        signal: this.#lifetime.signal,
      }).catch(() => {});
    }
  }

  async #write(frame: Row) {
    this.#lifetime.signal.throwIfAborted();
    const bytes = encoder.encode(
      JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n",
    );
    try {
      // A peer that waits for its output to be read may not read its input.
      await this.expedite(this.#writer.write(bytes));
    } catch (error) {
      this.#lifetime.abort(error);
      throw error;
    }
  }

  /**
   * Reads on until `work` settles, whatever `ready` says: answers share the
   * pipe with the frames that are held back.
   */
  expedite<T>(work: Promise<T>): Promise<T> {
    this.#expedited.add(work);
    this.#urgent.resolve();
    const done = () => this.#expedited.delete(work);
    void work.then(done, done);
    return work;
  }

  /** What the next frame has to wait for, if anything. */
  #hold(): Promise<void> | undefined {
    return this.#expedited.size ? undefined : this.handlers.ready?.();
  }

  async #held() {
    const { signal } = this.#lifetime;
    for (
      let ready = this.#hold();
      ready && !signal.aborted;
      ready = this.#hold()
    ) {
      this.#urgent = Promise.withResolvers<void>();
      await settledOrAborted(
        Promise.race([ready, this.#urgent.promise]),
        signal,
      );
    }
  }

  submit(method: string, params: Row, signal: AbortSignal): {
    readonly written: Promise<void>;
    readonly result: Promise<Row>;
  } {
    this.#lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    const id = ++this.#next;
    const pending = Promise.withResolvers<Row>();
    this.#pending.set(id, pending);
    const cancel = () => pending.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const result = pending.promise.finally(() => {
      this.#pending.delete(id);
      signal.removeEventListener("abort", cancel);
    });
    void result.catch(() => {});
    const written = this.#write({ id, method, params });
    void written.catch(pending.reject);
    return { written, result };
  }

  async call(method: string, params: Row, signal: AbortSignal): Promise<Row> {
    // The result also fails with the write and with the signal.
    return await this.expedite(this.submit(method, params, signal).result);
  }

  notify(method: string, params: Row): Promise<void> {
    return this.#write({ method, params });
  }

  #onFrame(frame: Row): void {
    if (frame.jsonrpc !== "2.0") throw new TypeError("Invalid ACP frame");
    const method = text(frame.method);
    const params = parseJsonRecord(frame.params);
    const { id } = frame;
    if (method && id === undefined) {
      this.handlers.notification(method, params);
      return;
    }
    if (method && (typeof id === "number" || typeof id === "string")) {
      if (
        !this.handlers.request(
          method,
          params,
          (result) => this.#write({ id, result }),
        )
      ) {
        void this.#failRequest(id);
      }
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    if (frame.error !== undefined) {
      const error = parseJsonRecord(frame.error);
      const code = typeof error.code === "number" ? error.code : -32603;
      const signIn = code === -32000 ||
        (code === -32603 &&
          text(error.message)?.startsWith("No browser is available here") ===
            true);
      pending.reject(new RpcError(code, signIn));
    } else if ("result" in frame) {
      pending.resolve(parseJsonRecord(frame.result));
    } else pending.reject(new TypeError("ACP reply has no result"));
  }

  async #failRequest(id: ID) {
    try {
      await this.#write({
        id,
        error: { code: -32601, message: "Unsupported ACP client request" },
      });
    } catch {
      this.#lifetime.abort();
    }
  }

  #onLine(line: string) {
    const frame = line.trim();
    if (!frame) return;
    try {
      const decoded = parseJson<unknown>(frame);
      const row = parseJsonRecord(decoded);
      if (row.jsonrpc === "2.0") {
        this.#onFrame(row);
        return;
      }
    } catch {
      // Diagnostics and invalid peer frames must not poison the next line.
    }
    this.handlers.stray(frame);
  }

  async #listen() {
    const reader = this.pipe.stdout.getReader();
    const decoder = new TextDecoder();
    const cancel = () => void reader.cancel().catch(() => {});
    const signal = this.#lifetime.signal;
    signal.addEventListener("abort", cancel, { once: true });
    let partial = "";
    try {
      while (!signal.aborted) {
        const item = await reader.read();
        if (item.done) break;
        const lines = (partial + decoder.decode(item.value, { stream: true }))
          .split("\n");
        partial = lines.pop()!;
        for (const line of lines) {
          if (this.#hold()) await this.#held();
          if (signal.aborted) break;
          this.#onLine(line);
        }
      }
      if (!signal.aborted) this.#onLine(partial + decoder.decode());
    } finally {
      this.#lifetime.abort();
      signal.removeEventListener("abort", cancel);
      for (const pending of this.#pending.values()) {
        pending.reject(new Error("ACP peer disconnected"));
      }
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  close(): Promise<void> {
    return this.#stopped ??= (async () => {
      this.#lifetime.abort();
      // The remote process can be holding the other end of a pending write.
      await Promise.all([this.pipe.close(), this.done.catch(() => {})]);
      this.#writer.releaseLock();
    })();
  }
}
