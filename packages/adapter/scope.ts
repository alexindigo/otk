// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterSink, EventEnvelope } from "./events.ts";

/** One start of an instance; OTK revokes it after stop() or the forced deadline. */
export interface StartBinding {
  readonly startToken: string;
  /** Aborted when this start is revoked. */
  readonly signal: AbortSignal;
  readonly revoked: boolean;
  /** Synchronously fences the sink for this start; idempotent. */
  revoke(): void;
}

/** OTK-side owner of an instance's stable sink facade. */
export interface StartScope {
  /** Handed to create() once; begin() re-binds it to each new start. */
  readonly sink: AdapterSink;
  /** The latest start, if any. */
  readonly current: StartBinding | undefined;
  /** Binds the sink to a new start; the previous start must be revoked first. */
  begin(startToken?: string): StartBinding;
}

export function createStartScope(
  onEvent: (event: EventEnvelope) => void,
): StartScope {
  let current: (StartBinding & { seq: number }) | undefined;
  let delivering = false;

  function begin(startToken: string = crypto.randomUUID()): StartBinding {
    if (current && !current.revoked) {
      throw new Error("The previous start is still bound");
    }
    const lifetime = new AbortController();
    const binding = {
      startToken,
      seq: 0,
      signal: lifetime.signal,
      get revoked() {
        return lifetime.signal.aborted;
      },
      revoke() {
        lifetime.abort();
      },
    };
    current = binding;
    return binding;
  }

  const sink: AdapterSink = {
    get startToken() {
      return current?.startToken ?? "";
    },
    get seq() {
      return current?.seq ?? 0;
    },
    emit(event) {
      const binding = current;
      if (!binding || binding.revoked || delivering) return -1;
      const assigned = binding.seq + 1;
      delivering = true;
      try {
        onEvent({ startToken: binding.startToken, seq: assigned, event });
        return binding.seq = assigned;
      } catch {
        return -1;
      } finally {
        delivering = false;
      }
    },
  };

  return {
    sink,
    get current() {
      return current;
    },
    begin,
  };
}
