// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission, AdmissionAcquireInput, Call } from "@otk/contract";
import { type NativeReadLane, ReadAdmission } from "@otk/harness";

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

/** Control and live activity reads acquire directly on the main thread so a
 * SQLite-busy or restarting digest worker can never stall prompt sends or
 * session idle/activity updates. */
export function bypassesDigestWorkerAdmission(lane: NativeReadLane): boolean {
  return lane === "control" || lane === "activity";
}

/** Adapt the existing worker permit owner for interactive/background lanes
 * while keeping control and live activity admission on a bounded main-thread
 * gate decoupled from the digest worker. */
export function hostedAdmission(
  acquireNative: (
    signal: AbortSignal,
    lane: NativeReadLane,
  ) => Promise<() => void>,
): Admission {
  const local = new ReadAdmission(undefined, 1, { control: 4, activity: 8 });
  return {
    async acquire(input, { signal }: Call) {
      signal.throwIfAborted();
      const lane = nativeLane(input);
      const free = bypassesDigestWorkerAdmission(lane)
        ? await local.acquire(signal, true, undefined, lane)
        : await acquireNative(signal, lane);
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
