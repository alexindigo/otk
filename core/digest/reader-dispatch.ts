// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestExecution } from "@otk/harness";
import type { Log } from "@otk/contract";
import {
  type ReaderComposition,
  ReaderExecution,
  resolveReader,
} from "./reader-execution.ts";
import { openReaderStorage } from "./reader-storage.ts";
import type { ReaderReply, ReaderRequest } from "./reader-wire.ts";

interface ReaderDispatchOptions {
  composition: readonly ReaderComposition[];
  execute<T>(
    priority: "background" | "interactive",
    signal: AbortSignal,
    task: (signal: AbortSignal, turn: DigestExecution) => Promise<T>,
  ): Promise<T>;
  post(message: ReaderReply): void;
  log: Log;
  exit(): void;
}

/** The existing worker scheduler owns all admission, not the selected reader. */
export function dispatchReader(options: ReaderDispatchOptions) {
  let active: ReaderExecution | undefined;
  let area: ReturnType<typeof openReaderStorage> | undefined;
  let closing = false;
  const requests = new Map<
    number,
    { abort: AbortController; done: Promise<void> }
  >();

  function start(input: Extract<ReaderRequest, { t: "start" }>): void {
    if (active || closing) throw new Error("Reader already started");
    const create = resolveReader(options.composition, input.name);
    area = openReaderStorage(input.dataDir);
    active = new ReaderExecution(create, input.setup, {
      generation: input.generation,
      dataDir: input.dataDir,
      storage: area.storage,
      log: options.log,
      report(input) {
        if (!closing) options.post({ t: "report", input });
      },
      sourceChanged() {
        if (!closing) options.post({ t: "source-changed" });
      },
    });
    options.post({ t: "ready" });
  }

  function run(input: Extract<ReaderRequest, { t: "scan" | "read" }>): void {
    const reader = active;
    if (!reader || closing || requests.has(input.id)) {
      throw new Error("Reader is not accepting calls");
    }
    const { id } = input;
    const abort = new AbortController();
    const done = options.execute(
      input.t === "scan" ? "background" : "interactive",
      abort.signal,
      async function readOrScan(signal, turn): Promise<ReaderReply> {
        return input.t === "scan"
          ? {
            t: "scan",
            id,
            value: await reader.scan(input.input, signal, turn),
          }
          : {
            t: "read",
            id,
            value: await reader.read(input.input, signal, turn),
          };
      },
    ).then(function publish(reply) {
      if (!closing && !abort.signal.aborted) options.post(reply);
    }).catch(function failed() {
      if (!closing && !abort.signal.aborted) options.post({ t: "failed", id });
    }).finally(function release() {
      requests.delete(id);
    });
    requests.set(id, { abort, done });
  }

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    const joining = [...requests.values()];
    for (const request of joining) request.abort.abort();
    try {
      await active?.close({ signal: new AbortController().signal });
      await Promise.allSettled(joining.map(function task(request) {
        return request.done;
      }));
    } finally {
      await area?.close();
      options.post({ t: "closed" });
      options.exit();
    }
  }

  return function receive(input: ReaderRequest): void {
    try {
      switch (input.t) {
        case "start":
          start(input);
          break;
        case "scan":
        case "read":
          run(input);
          break;
        case "cancel":
          requests.get(input.id)?.abort.abort();
          break;
        case "close":
          void close().catch(function failedClose() {
            options.post({ t: "failed" });
          });
          break;
      }
    } catch {
      options.post({ t: "failed", ...("id" in input && { id: input.id }) });
    }
  };
}
