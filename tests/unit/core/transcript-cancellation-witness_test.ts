// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { TranscriptAdmission } from "../../../core/requests/transcript-admission.ts";
import {
  observeTranscriptCancellations,
  type TranscriptCancellation,
} from "../../support/transcript-cancellation-witness.ts";

const identity = { connection: "peer", sessionID: "body", variant: "newest" };

for (const replacement of [false, true]) {
  Deno.test(
    replacement
      ? "S' rejects a cancellation while a same-identity consumer is live"
      : "S' witnesses the physical abort only after the last detach",
    async () => {
      const original = TranscriptAdmission.prototype.read;
      const witness = observeTranscriptCancellations();
      const admission = new TranscriptAdmission({
        classify: () => "current" as const,
        current: "current",
        slots: [{ lane: "current", capacity: 1 }],
      });
      const first = new AbortController(), last = new AbortController();
      const reason = new Error("last receipt released");
      const entered = Promise.withResolvers<AbortSignal>();
      const finish = Promise.withResolvers<void>();
      const observed: TranscriptCancellation[] = [];
      const foreign = new AbortController();
      try {
        const read = admission.read(
          { ...identity, signal: first.signal },
          () => {},
          async (signal) => {
            entered.resolve(signal);
            await finish.promise;
            observed.push(
              witness.record(identity.sessionID, true, signal),
              witness.record(identity.sessionID, true, foreign.signal),
              witness.record("other", false, signal),
            );
          },
        );
        const run = await entered.promise;
        const sibling = admission.read(
          { ...identity, signal: last.signal },
          () => {},
          () => Promise.resolve(),
        );
        const detached = read.catch((reason) => reason);
        const finalDetach = sibling.catch((reason) => reason);
        first.abort(new Error("first receipt released"));
        assertEquals(run.aborted, false);
        last.abort(reason);
        foreign.abort(reason);
        // Native catches may be reached after all receipt promises are retired.
        await detached;
        assertStrictEquals(await finalDetach, reason);
        const next = replacement
          ? admission.read(
            { ...identity, signal: new AbortController().signal },
            () => {},
            () => Promise.resolve(),
          )
          : undefined;
        finish.resolve();
        await next;
        await admission.idle();
        assertEquals(observed.length, 3);
        const [event, unrelatedSignal, otherSession] = observed;
        assertEquals(event, {
          id: identity.sessionID,
          foreground: true,
          liveConsumers: replacement ? 1 : 0,
          reason: { name: "Error", message: reason.message },
          classification: replacement ? "retained-consumer" : "last-consumer",
        });
        if (!replacement) {
          assertEquals(unrelatedSignal.reason, event.reason);
          assertEquals(unrelatedSignal.classification, "unmatched-abort");
        }
        assertEquals(otherSession.classification, "unknown-association");
        assertEquals(otherSession.liveConsumers, "unknown");
        assertEquals(
          witness.record(identity.sessionID, true, run).classification,
          "unknown-association",
        );
      } finally {
        finish.resolve();
        await admission.idle();
        witness.restore();
      }
      assertStrictEquals(TranscriptAdmission.prototype.read, original);
    },
  );
}
