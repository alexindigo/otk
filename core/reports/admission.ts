// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission, AdmissionAcquireInput, Call } from "@otk/contract";
import type { NativeReadLane } from "@otk/harness";

function nativeLane({ lane }: AdmissionAcquireInput): NativeReadLane {
  switch (lane) {
    case "activity":
    case "background":
    case "bulk":
    case "catalog":
    case "control":
    case "isolated":
      return lane as NativeReadLane;
    default:
      return "interactive";
  }
}

/** Adapt the existing worker permit owner without adding a second queue. */
export function hostedAdmission(
  acquireNative: (
    signal: AbortSignal,
    lane: NativeReadLane,
  ) => Promise<() => void>,
): Admission {
  return {
    async acquire(input, { signal }: Call) {
      signal.throwIfAborted();
      const free = await acquireNative(signal, nativeLane(input));
      if (signal.aborted) {
        free();
        signal.throwIfAborted();
      }
      let pending = true;
      return {
        release() {
          if (!pending) return;
          pending = false;
          free();
        },
      };
    },
  };
}
