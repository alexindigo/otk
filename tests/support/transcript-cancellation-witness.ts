// SPDX-License-Identifier: LGPL-3.0-only
import { AsyncLocalStorage } from "node:async_hooks";
import { TranscriptAdmission } from "../../core/requests/transcript-admission.ts";

export interface TranscriptCancellation {
  id: string;
  foreground: boolean;
  liveConsumers: number | "unknown";
  reason: string | { name: string; message: string };
  classification:
    | "last-consumer"
    | "retained-consumer"
    | "unknown-association"
    | "unmatched-abort";
}

interface PhysicalRead {
  id: string;
  signal: AbortSignal;
  live(): number;
  abort?: { live: number; matched: boolean };
}

/** Observe the real scheduler only for the lifetime of the mixed fixture. */
export function observeTranscriptCancellations() {
  type Admission = TranscriptAdmission<string>;
  type Registration = { signal: AbortSignal };
  type DemandSignals = Map<string, Set<Registration>>;
  const prototype: Admission = TranscriptAdmission.prototype;
  const original = prototype.read;
  const running = new AsyncLocalStorage<PhysicalRead>();
  const byAdmission = new WeakMap<Admission, DemandSignals>();

  function read(
    this: Admission,
    ...[demand, admit, run, delivery]: Parameters<Admission["read"]>
  ) {
    const identities: DemandSignals = byAdmission.get(this) ?? new Map();
    byAdmission.set(this, identities);
    const key = JSON.stringify([
      demand.connection,
      demand.sessionID,
      demand.variant,
    ]);
    const consumers = identities.get(key) ?? new Set<Registration>();
    identities.set(key, consumers);
    const registration = { signal: demand.signal };
    consumers.add(registration);

    function remove() {
      consumers.delete(registration);
      if (!consumers.size) identities.delete(key);
    }
    function observeRun(...[signal, lane, shared]: Parameters<typeof run>) {
      function signals() {
        return [...(identities.get(key) ?? [])].map(({ signal }) => signal);
      }
      const physical: PhysicalRead = {
        id: demand.sessionID,
        signal,
        live: () => signals().filter((consumer) => !consumer.aborted).length,
      };
      // Consumer promises can reject before native cleanup reaches its catch.
      // Capture ownership and match the reason on the physical abort edge.
      function aborted() {
        physical.abort = {
          live: physical.live(),
          matched: signals().some((consumer) =>
            consumer.aborted && Object.is(consumer.reason, signal.reason)
          ),
        };
      }
      function unlisten() {
        signal.removeEventListener("abort", aborted);
      }
      signal.addEventListener("abort", aborted, { once: true });
      try {
        const result = running.run(physical, run, signal, lane, shared);
        void result.then(unlisten, unlisten);
        return result;
      } catch (error) {
        unlisten();
        throw error;
      }
    }
    try {
      const result = original.call(this, demand, admit, observeRun, delivery);
      void result.then(remove, remove);
      return result;
    } catch (error) {
      remove();
      throw error;
    }
  }

  function record(
    id: string,
    foreground: boolean,
    signal: AbortSignal,
  ): TranscriptCancellation {
    const physical = running.getStore();
    const associated = physical?.id === id ? physical : undefined;
    const liveConsumers = associated?.live() ?? "unknown";
    const reason: unknown = signal.reason;
    const abort = associated?.abort;
    let classification: TranscriptCancellation["classification"];
    if (!associated) classification = "unknown-association";
    else if (liveConsumers !== 0 || (abort && abort.live !== 0)) {
      classification = "retained-consumer";
    } else if (
      signal === associated.signal && signal.aborted && abort?.matched
    ) classification = "last-consumer";
    else classification = "unmatched-abort";
    return {
      id,
      foreground,
      liveConsumers,
      reason: reason instanceof DOMException || reason instanceof Error
        ? { name: reason.name, message: reason.message }
        : String(reason),
      classification,
    };
  }

  function restore() {
    if (prototype.read === read) prototype.read = original;
  }
  prototype.read = read;
  return { record, restore };
}
