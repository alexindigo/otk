// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DurableStore,
  readSessionOwner,
  readSessionPlacement,
  type StoreQueries,
} from "@otk/store";
import type { DiagnosticSink } from "@otk/protocol";
import { OwnershipMap } from "../index/ownership.ts";
import type {
  ApplicationWrite,
  ApplicationWriterConfig,
} from "./durable-commands.ts";

export function sessionOwnershipReads(queries: StoreQueries) {
  return {
    get: (id: string) => readSessionOwner(queries, id),
    placement: (id: string) => readSessionPlacement(queries, id),
  };
}

export function workerOwnership<
  Reads extends {
    ownership: ReturnType<typeof sessionOwnershipReads>;
  },
>(
  writer: Pick<
    DurableStore<ApplicationWrite, Reads, ApplicationWriterConfig>,
    "execute" | "read"
  >,
  diagnostic: DiagnosticSink,
): OwnershipMap {
  return new OwnershipMap(writer.read.ownership, diagnostic, {
    async claim(input) {
      return (await writer.execute({ name: "sessionOwners.claim", input }))
        .value;
    },
    async recordPlacement(input) {
      return (await writer.execute({
        name: "sessionOwners.recordPlacement",
        input,
      })).value;
    },
  });
}
