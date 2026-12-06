// SPDX-License-Identifier: LGPL-3.0-only
import type { IndexEntry } from "@otk/protocol";
import { RequestFailure } from "./failures.ts";
import { type FailureValue, failureValue } from "./failure-features.ts";
import type { BodyTarget } from "./transcripts.ts";

/** The Session Directory refused a read: the session was deleted, or native
 * said it does not exist. Nothing retries such a read. */
export function isSessionMissing(cause: unknown): boolean {
  return cause instanceof RequestFailure &&
    cause.failure.code === "session.missing";
}

/** The browser's projection of the sidecar's Session Directory refusals. It
 * is not a second existence authority: it only remembers what the sidecar
 * said, until a newer live index row shows the session again. */
export interface SessionVerdicts {
  refuse(target: BodyTarget, cause: unknown): void;
  /** The refusal's failure while it stands; undefined once cleared. */
  refused(target: BodyTarget): FailureValue | undefined;
}

export function createSessionVerdicts(
  entry: (sidecarId: string, id: string) => IndexEntry | undefined,
  changed?: (target: BodyTarget) => void,
): SessionVerdicts {
  const refusals = new Map<
    string,
    { at?: number; failure: FailureValue }
  >();
  const key = (target: BodyTarget) =>
    JSON.stringify([target.sidecarId, target.sessionID]);
  return {
    refuse(target, cause) {
      const id = key(target);
      if (refusals.has(id)) return;
      refusals.set(id, {
        at: entry(target.sidecarId, target.sessionID)?.timeUpdated,
        failure: failureValue(cause),
      });
      changed?.(target);
    },
    refused(target) {
      const id = key(target);
      const refusal = refusals.get(id);
      if (!refusal) return;
      const current = entry(target.sidecarId, target.sessionID);
      if (
        current && !current.deleted &&
        (refusal.at === undefined || current.timeUpdated > refusal.at)
      ) {
        refusals.delete(id);
        return;
      }
      return refusal.failure;
    },
  };
}
