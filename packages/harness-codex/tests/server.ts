// SPDX-License-Identifier: LGPL-3.0-only
import type { PipeResult } from "@otk/contract";
import { CodexError } from "../rpc.ts";

type Frame = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
export type Reply = (
  params: Record<string, unknown>,
  child: ServerChild,
) => unknown;

/** One scripted app-server child, speaking raw lines rather than our client. */
export class ServerChild {
  readonly #output: WritableStreamDefaultWriter<Uint8Array>;
  readonly #asked = new Map<string | number, PromiseWithResolvers<Frame>>();
  readonly run: PipeResult;
  ended = false;

  constructor(
    readonly number: number,
    private readonly server: ScriptedServer,
    signal: AbortSignal,
  ) {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    this.#output = output.writable.getWriter();
    this.run = {
      handle: String(number),
      stdin: input.writable,
      stdout: output.readable,
      stderr: new ReadableStream({ start: (stream) => stream.close() }),
    };
    signal.addEventListener("abort", () => void this.exit(), { once: true });
    void this.#read(input.readable).catch(() => {});
  }

  async raw(line: string) {
    await this.#output.write(new TextEncoder().encode(line + "\n"));
  }

  send(frame: Frame) {
    return this.raw(JSON.stringify(frame));
  }

  notify(method: string, params: Record<string, unknown>) {
    return this.send({ method, params });
  }

  /** Ask OTK, as an approval does; settles with OTK's whole reply. */
  async ask(id: string | number, method: string, params: unknown) {
    const asked = Promise.withResolvers<Frame>();
    this.#asked.set(id, asked);
    await this.send({ id, method, params: params as Frame["params"] });
    return await asked.promise;
  }

  async exit() {
    if (this.ended) return;
    this.ended = true;
    await this.#output.close().catch(() => {});
  }

  async #read(input: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of input) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const frame: Frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        void this.#receive(frame);
      }
    }
  }

  async #receive(frame: Frame) {
    const { id, method, params = {} } = frame;
    if (method === undefined) {
      this.#asked.get(id!)?.resolve(frame);
      return;
    }
    this.server.received.push({ method, params, child: this.number });
    if (id === undefined) return;
    try {
      const reply = this.server.replies[method];
      if (!reply) throw new CodexError(-32601);
      const result = await reply(params, this);
      if (!this.ended) await this.send({ id, result });
    } catch (error) {
      const { code, detail } = error instanceof CodexError
        ? error
        : new CodexError(-32603);
      if (!this.ended) {
        await this.send({ id, error: { code, message: detail } });
      }
    }
  }
}

export class ScriptedServer {
  readonly children: ServerChild[] = [];
  readonly received: {
    method: string;
    params: Record<string, unknown>;
    child: number;
  }[] = [];

  constructor(readonly replies: Record<string, Reply> = {}) {
    replies.initialize ??= () => ({ userAgent: "otk/0.180.0 (Linux) otk" });
  }

  get child(): ServerChild {
    return this.children.at(-1)!;
  }

  methods(): string[] {
    return this.received.map(({ method }) => method);
  }

  pipe(signal: AbortSignal): Promise<PipeResult> {
    const child = new ServerChild(this.children.length + 1, this, signal);
    this.children.push(child);
    return Promise.resolve(child.run);
  }
}
