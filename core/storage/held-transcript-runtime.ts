// SPDX-License-Identifier: LGPL-3.0-only
import type { DurableStore } from "@otk/store";
import type { HeldWindowWrites } from "../features/held-transcripts.ts";
import { packHeldContent, packHeldPage } from "../held-transcript-input.ts";
import type { DirectoryWrites } from "../index/session-reads.ts";
import type {
  ApplicationWrite,
  ApplicationWriterConfig,
} from "./durable-commands.ts";

type Writer = Pick<
  DurableStore<ApplicationWrite, unknown, ApplicationWriterConfig>,
  "execute"
>;

/** Tracks acknowledgements already submitted to the writer. This does not
 * schedule SQLite work; native parser owners join it at their own boundary. */
export class HeldPublicationWork {
  #pending = new Set<Promise<void>>();
  #failures: unknown[] = [];

  track(work: void | Promise<void>): void {
    if (!work) return;
    const pending = work.catch((error) => {
      if (!this.#failures.length) this.#failures.push(error);
    }).finally(() => this.#pending.delete(pending));
    this.#pending.add(pending);
  }

  async join(): Promise<void> {
    while (this.#pending.size) await Promise.all(this.#pending);
    if (this.#failures.length) throw this.#failures.shift();
  }
}

export function workerHeldWindow(writer: Writer): HeldWindowWrites {
  return {
    async newest(session, page, generation) {
      await writer.execute({
        name: "heldTranscript.newest",
        input: { session, page: packHeldPage(page), generation },
      });
    },
    async content(session, input, existing) {
      await writer.execute({
        name: "heldTranscript.content",
        input: { session, operation: packHeldContent(input), existing },
      });
    },
    async invalidate(session, repair) {
      await writer.execute({
        name: "heldTranscript.invalidate",
        input: { session, repair },
      });
    },
    async lifetime(session, deleted) {
      await writer.execute({
        name: "heldTranscript.lifetime",
        input: { session, deleted },
      });
    },
  };
}

export function workerSessionDirectory(writer: Writer): DirectoryWrites {
  return {
    async missing(input) {
      return (await writer.execute({ name: "sessionDirectory.missing", input }))
        .value;
    },
    async found(input) {
      return (await writer.execute({ name: "sessionDirectory.found", input }))
        .value;
    },
  };
}
