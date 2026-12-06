// SPDX-License-Identifier: LGPL-3.0-only
import { TranscriptPublication } from "../../core/transcript-publication.ts";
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
