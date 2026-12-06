// SPDX-License-Identifier: LGPL-3.0-only
import type { FromWorker, ToWorker } from "../../core/digest/protocol.ts";
import { resources } from "./resources.ts";

/** Exercise the serving bridge's real error handler without violating the
 * digest command schema or throwing an uncaught error inside the worker. */
export function digestWorkerFault(witness?: {
  sent?(command: ToWorker): void;
  received?(message: FromWorker): void;
}): (instance?: string) => void {
  const Worker = globalThis.Worker;
  const workers = new Map<string | undefined, Worker>();
  globalThis.Worker = class extends Worker {
    readonly digest: boolean;
    constructor(source: string | URL, options?: WorkerOptions) {
      super(source, options);
      this.digest = String(source).endsWith("/core/digest/worker.ts");
      if (!this.digest) return;
      workers.set(options?.name, this);
      this.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
        witness?.received?.(data);
      });
    }
    override postMessage(
      value: unknown,
      transferOrOptions?: Transferable[] | StructuredSerializeOptions,
    ): void {
      if (this.digest) witness?.sent?.(value as ToWorker);
      if (Array.isArray(transferOrOptions)) {
        super.postMessage(value, transferOrOptions);
      } else super.postMessage(value, transferOrOptions);
    }
  };
  resources().defer("restore digest worker constructor", () => {
    globalThis.Worker = Worker;
  });
  return function failDigestWorker(instance?: string): void {
    const worker = workers.get(instance && `digest:${instance}`);
    if (!worker) throw new Error(`No running digest worker for ${instance}`);
    const uncanceled = worker.dispatchEvent(
      new ErrorEvent("error", {
        cancelable: true,
        message: "Digest worker transport failed",
      }),
    );
    if (uncanceled) throw new Error("Digest bridge did not handle worker loss");
  };
}
