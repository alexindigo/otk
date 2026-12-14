// SPDX-License-Identifier: LGPL-3.0-only
import { TranscriptPublication } from "../../core/transcript-publication.ts";
import { IndexStore } from "../../core/index/store.ts";
import {
  type HarnessSink,
  readTranscriptPage,
  SessionIndex,
  type TranscriptIngress,
} from "@otk/harness";
import type { ContentClock, ContentOp, MessagePolicy } from "@otk/protocol";
import { cfg } from "./config.ts";

/** Test producers use the same projection-before-sequencing path as main. */
export function testPublication(
  policy: Pick<MessagePolicy, "replayops" | "replaybytes"> = cfg().messages,
  emit?: (id: string, op: ContentOp, clock?: ContentClock) => void,
): TranscriptPublication {
  const value = new TranscriptPublication(policy);
  if (emit) value.bind(emit);
  return value;
}

/** Give a directly driven fixture the host replay fence around its native page read. */
export function fixturePageReader(
  replay: Pick<TranscriptIngress["replay"], "clock" | "version">,
): <T>(
  id: string,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
) => Promise<T> {
  return function readPage<T>(
    id: string,
    signal: AbortSignal | undefined,
    read: () => Promise<T>,
  ): Promise<T> {
    return readTranscriptPage(replay, id, signal, read);
  };
}

/** A recording sink still needs the same index the product supplies. */
export function withTestIndex(sink: HarnessSink): HarnessSink {
  if (sink.index) return sink;
  const index = new IndexStore();
  index.observe(function record(entry) {
    sink.indexUpsert(entry);
  });
  return {
    ...sink,
    index,
    indexUpsert: index.upsertMetadata.bind(index),
    indexRemove(id) {
      index.remove(id);
      sink.indexRemove(id);
    },
    indexReset(rows) {
      index.resetMetadata(rows);
      sink.indexReset(rows);
    },
  };
}

/** Observe what the real index publishes after each accepted catalog write. */
export function observedCatalogIndex(
  publish?: (
    entry: NonNullable<ReturnType<SessionIndex["getMetadata"]>>,
  ) => void,
): SessionIndex {
  class ObservedIndex extends SessionIndex {
    override upsertCatalog(...args: Parameters<SessionIndex["upsertCatalog"]>) {
      super.upsertCatalog(...args);
      for (const { id } of args[0]) {
        const row = this.getMetadata(id);
        if (row) publish?.(row);
      }
    }
  }
  return new ObservedIndex();
}
