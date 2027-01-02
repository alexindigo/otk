// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestExecution } from "@otk/harness";
import type { Log } from "@otk/contract";
import {
  type ReaderComposition,
  ReaderExecution,
  resolveReader,
} from "./reader-execution.ts";
import {
  DEFAULT_READER_STORAGE_BUSY,
  openReaderStorage,
} from "./reader-storage.ts";
import { sqliteRetry } from "./sqlite-lock.ts";
import type { ReaderReply, ReaderRequest } from "./reader-wire.ts";

interface ReaderDispatchOptions {
  openStorage?: typeof openReaderStorage;
  startBusy?: { busyms: number; retryms: number };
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
  let starting: { abort: AbortController; done: Promise<void> } | undefined;
  const requests = new Map<
    number,
    { abort: AbortController; done: Promise<void> }
  >();

  function start(input: Extract<ReaderRequest, { t: "start" }>): void {
    if (active || starting || closing) {
      throw new Error("Reader already started");
    }
    const create = resolveReader(options.composition, input.name);
    const abort = new AbortController();
    const open = options.openStorage ?? openReaderStorage;
    const busy = options.startBusy ?? DEFAULT_READER_STORAGE_BUSY;
    const done = sqliteRetry(
      () => open(input.dataDir),
      abort.signal,
      busy,
      (ready) => ready,
    ).then(async function ready(opened) {
      if (closing || abort.signal.aborted) {
        await opened.close();
        return;
      }
      let created: ReaderExecution;
      try {
        created = new ReaderExecution(create, input.setup, {
          generation: input.generation,
          dataDir: input.dataDir,
          storage: opened.storage,
          log: options.log,
          report(input) {
            if (!closing) options.post({ t: "report", input });
          },
          sourceChanged() {
            if (!closing) options.post({ t: "source-changed" });
          },
        });
      } catch (error) {
        await opened.close().catch(() => {});
        throw error;
      }
      area = opened;
      active = created;
      starting = undefined;
      options.post({ t: "ready" });
    }).catch(function failedStart() {
      starting = undefined;
      if (!closing && !abort.signal.aborted) options.post({ t: "failed" });
    });
    starting = { abort, done };
  }

  function run(input: Extract<ReaderRequest, { t: "scan" | "read" }>): void {
    if ((!active && !starting) || closing || requests.has(input.id)) {
      throw new Error("Reader is not accepting calls");
    }
    const { id } = input;
    const pendingStart = starting;
    const abort = new AbortController();
    const done = (async function runRequest(): Promise<void> {
      try {
        if (pendingStart) await pendingStart.done;
        const reader = active;
        if (!reader || closing || abort.signal.aborted) {
          if (!closing && !abort.signal.aborted && !reader) {
            options.post({ t: "failed", id });
          }
          return;
        }
        const reply = await options.execute(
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
        );
        if (!closing && !abort.signal.aborted) options.post(reply);
      } catch {
        if (!closing && !abort.signal.aborted) {
          options.post({ t: "failed", id });
        }
      } finally {
        requests.delete(id);
      }
    })();
    requests.set(id, { abort, done });
  }

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    starting?.abort.abort();
    const joining = [...requests.values()];
    for (const request of joining) request.abort.abort();
    try {
      await Promise.allSettled([starting?.done]);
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
