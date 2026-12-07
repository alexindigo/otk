// SPDX-License-Identifier: LGPL-3.0-only
import {
  compareTranscriptVersion,
  type TranscriptReadWitness,
} from "@otk/protocol";
import type { ContentReplay } from "./content-replay.ts";
import { HarnessError } from "./types.ts";

/** Internal retirement of an adapter lease, not a failed public operation. */
export class TranscriptReadRace extends DOMException {
  constructor(readonly witness: TranscriptReadWitness) {
    super("Transcript read superseded", "AbortError");
  }
}

/** Clocked replay lost the capture, not the underlying native history. */
export class TranscriptCaptureRace extends Error {}

export async function readTranscriptPage<T>(
  replay: Pick<ContentReplay, "clock" | "version">,
  sessionID: string,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
): Promise<T> {
  const before = replay.version(sessionID), from = replay.clock(sessionID);
  try {
    return await read();
  } catch (reason) {
    if (signal?.aborted) throw reason;
    const version = replay.version(sessionID), clock = replay.clock(sessionID);
    if (
      reason instanceof TranscriptCaptureRace ||
      (reason instanceof HarnessError &&
        (reason.code === "cursor-stale" || reason.code === "capture-stale")) ||
      (reason instanceof DOMException && reason.name === "AbortError" &&
        (clock.epoch !== from.epoch ||
          compareTranscriptVersion(version, before) > 0))
    ) throw new TranscriptReadRace({ owner: { sessionID }, version, clock });
    throw reason;
  }
}
