// SPDX-License-Identifier: LGPL-3.0-only
import type { DurableStore, Finishes } from "@otk/store";
import type { IndexStore } from "../index/store.ts";
import type { OwnershipMap } from "../index/ownership.ts";
import type {
  ApplicationWrite,
  ApplicationWriterConfig,
} from "./durable-commands.ts";

type Writer = Pick<
  DurableStore<ApplicationWrite, unknown, ApplicationWriterConfig>,
  "execute"
>;

/** Bind only in the WAL/worker composition. This attachment adds no storage
 * owner and the warm shortcut consults the last acknowledged view. */
export function bindWorkerHistory(
  index: IndexStore,
  writer: Writer,
  ownership: OwnershipMap,
  finishes: Finishes,
): () => void {
  return index.batchAcknowledgedHistory({
    owner: (id) => ownership.get(id),
    terminal: (id) => finishes.token(id),
    write: (input, lane) =>
      writer.execute({ name: "startupHistory", input }, lane),
    apply(result, instance) {
      for (const { id, terminal } of result.terminals) {
        finishes.publishCommitted(id, terminal);
      }
      ownership.installAcknowledgedClaims(result.claimed, instance);
    },
  });
}
