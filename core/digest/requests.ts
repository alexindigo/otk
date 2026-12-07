// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DigestExecution,
  DigestPriority,
  DigestScheduler,
} from "@otk/harness";
import type { ProviderReadCommand } from "./protocol.ts";

type ScheduledDigestCommand =
  | Pick<ProviderReadCommand, "t" | "priority">
  | {
    t:
      | "hydrate"
      | "projects"
      | "catalog"
      | "deleted"
      | "transcript"
      | "detail"
      | "retained.list"
      | "deleteIntent";
  };

export function digestRequestPriority(
  message: ScheduledDigestCommand,
): DigestPriority {
  switch (message.t) {
    case "hydrate":
    case "projects":
    case "catalog":
      // Mandatory inventory does not borrow foreground native capacity.
      return "attention";
    case "read":
      return message.priority === "user" ? "interactive" : message.priority;
    case "deleted":
    case "transcript":
    case "detail":
    case "retained.list":
    case "deleteIntent":
      return "interactive";
  }
}

/** Worker-local request lifetimes. Finished/unknown cancellation is a no-op. */
export class DigestRequests {
  #active = new Map<
    number,
    {
      controller: AbortController;
      task: Promise<unknown>;
      promotion?: AbortController;
    }
  >();
  #closed = false;
  #last = 0;
  constructor(
    readonly generation: string,
    readonly scheduler: DigestScheduler,
  ) {}
  run<T>(
    generation: string,
    id: number,
    read: (
      signal: AbortSignal,
      execution: DigestExecution,
      promotion?: AbortSignal,
    ) => Promise<T>,
    priority: DigestPriority = "interactive",
    interruptible = false,
    optional = false,
    finishing: boolean | (() => boolean) = false,
    promotable = false,
  ): Promise<T> {
    if (
      this.#closed || generation !== this.generation ||
      !Number.isSafeInteger(id) || id <= this.#last
    ) return Promise.reject(new Error("Invalid digest request lifetime"));
    this.#last = id;
    const controller = new AbortController();
    const promotion = promotable ? new AbortController() : undefined;
    const task = this.scheduler.execute(
      (signal, execution) => read(signal, execution, promotion?.signal),
      controller.signal,
      priority,
      interruptible,
      finishing,
      optional,
      promotion?.signal,
    )
      .finally(() => {
        this.#active.delete(id);
      });
    this.#active.set(id, { controller, task, promotion });
    return task;
  }
  promote(generation: string, id: number): void {
    if (!this.#closed && generation === this.generation) {
      const request = this.#active.get(id);
      if (request && !request.controller.signal.aborted) {
        request.promotion?.abort();
      }
    }
  }
  cancel(generation: string, id: number): void {
    if (generation === this.generation) {
      this.#active.get(id)?.controller.abort(
        new DOMException("Digest request cancelled", "AbortError"),
      );
    }
  }
  async stop(): Promise<void> {
    this.#closed = true;
    const active = [...this.#active.values()];
    for (const request of active) {
      request.controller.abort(
        new DOMException("Digest worker stopped", "AbortError"),
      );
    }
    await Promise.allSettled(active.map((request) => request.task));
  }
}
