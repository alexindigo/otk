// SPDX-License-Identifier: LGPL-3.0-only
import { TranscriptPublication } from "../../core/transcript-publication.ts";
import { IndexStore } from "../../core/index/store.ts";
import type { HarnessSink } from "@otk/harness";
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
