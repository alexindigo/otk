// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterContext } from "./adapter.ts";
import { AdapterError } from "./errors.ts";
import type { AdapterSink, EmitReceipt, EventEnvelope } from "./events.ts";
import { closedChannel, invokeHook } from "./hook-channel.ts";
import type { AdapterHookHost } from "./hooks.ts";

/** One start of an instance; OTK revokes it after stop() or the forced deadline. */
export interface StartBinding {
  readonly startToken: string;
  /** Aborted when this start is revoked, with the reason given for it. */
  readonly signal: AbortSignal;
  readonly revoked: boolean;
  /**
   * Call before the adapter's stop(), so that an adapter that waits can finish:
   * settles a pending `ready` and asks for no other, and rejects hooks that wait
   * for a decision and every later one. Events still count.
   */
  beginStop(): void;
  /**
   * Synchronously fences the sink and the hook channel for this start;
   * idempotent. Events accepted before are still handed to the consumer.
   */
  revoke(reason?: unknown): void;
}

/** Numbers of events a start may have published but not yet had consumed. */
export interface EventLimits {
  /** From here on receipts carry `ready`. */
  readonly high: number;
  /** Below this a pending `ready` resolves. */
  readonly low: number;
  /** Here the start is revoked: its adapter does not wait. */
  readonly revoke: number;
}

/** Every member of T by name, so that an optional one cannot be forgotten. */
type Complete<T> = { readonly [Key in keyof Required<T>]: T[Key] };

/** What an adapter gets from OTK besides its identity and settings. */
type AdapterChannels = Complete<
  Omit<AdapterContext, "instanceID" | "settings">
>;

/** OTK-side owner of an instance's stable sink and hook facades. */
export interface StartScope {
  /**
   * Handed to create() once; begin() re-binds them to each new start. Spread
   * them into the context, so that none is left out.
   */
  readonly channels: AdapterChannels;
  readonly sink: AdapterSink;
  readonly limits: EventLimits;
  /** The latest start, if any. */
  readonly current: StartBinding | undefined;
  /** Binds the channels to a new start; revoke the previous one first. */
  begin(startToken?: string): StartBinding;
}

export interface StartScopeOptions {
  /** Unconsumed events at which OTK asks the adapter to wait. */
  readonly highWaterMark?: number;
  /** Decides hooks. Without it adapters get no hook channel. */
  readonly hooks?: AdapterHookHost;
}

/**
 * Consumes one event. A returned promise says when it is done; the next event
 * waits for that. A consumer that fails has lost an event, so its start ends.
 */
export type EventConsumer = (event: EventEnvelope) => void | Promise<void>;

export function eventLimits(highWaterMark = 256): EventLimits {
  if (!Number.isSafeInteger(highWaterMark) || highWaterMark < 1) {
    throw new RangeError("Invalid high-water mark");
  }
  return {
    high: highWaterMark,
    low: Math.max(1, Math.floor(highWaterMark / 2)),
    revoke: highWaterMark * 8,
  };
}

/** Why OTK ended a start whose events did not all reach their consumer. */
function brokenStream(
  category: AdapterError["category"],
  code: string,
  message: string,
  options?: ErrorOptions,
): AdapterError {
  return new AdapterError({
    category,
    code,
    message,
    effect: "uncertain",
    retry: "reconcile-first",
  }, options);
}

interface Binding extends StartBinding {
  /** Aborted when this start stops or is revoked, whichever comes first. */
  readonly closing: AbortSignal;
  seq: number;
  unconsumed: number;
  receipt(seq: number): EmitReceipt;
  consumed(): void;
}

function createBinding(startToken: string, limits: EventLimits): Binding {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const closing = new AbortController();
  let ready: PromiseWithResolvers<void> | undefined;

  function settle() {
    ready?.resolve();
    ready = undefined;
  }

  return {
    startToken,
    signal,
    closing: closing.signal,
    seq: 0,
    unconsumed: 0,
    get revoked() {
      return signal.aborted;
    },
    beginStop() {
      closing.abort();
      settle();
    },
    revoke(reason) {
      lifetime.abort(reason);
      closing.abort(signal.reason);
      settle();
    },
    receipt(seq) {
      const { unconsumed } = this;
      if (unconsumed >= limits.revoke) {
        this.revoke(brokenStream(
          "protocol",
          "event-backpressure-ignored",
          `The adapter published ${unconsumed} events that nobody has consumed yet, without waiting for ready`,
        ));
      }
      if (unconsumed < limits.high || closing.signal.aborted) {
        return { seq };
      }
      ready ??= Promise.withResolvers<void>();
      return { seq, ready: ready.promise };
    },
    consumed() {
      if (--this.unconsumed < limits.low) settle();
    },
  };
}

export function createStartScope(
  consume: EventConsumer,
  { highWaterMark, hooks: host }: StartScopeOptions = {},
): StartScope {
  const limits = eventLimits(highWaterMark);
  const queue: { readonly binding: Binding; readonly entry: EventEnvelope }[] =
    [];
  let current: Binding | undefined;
  let delivering = false;

  function begin(startToken: string = crypto.randomUUID()): StartBinding {
    if (current && !current.revoked) {
      throw new Error("The previous start is still bound");
    }
    return current = createBinding(startToken, limits);
  }

  /** Hands over queued events one by one, at once as long as nothing waits. */
  async function deliver() {
    if (delivering) return;
    delivering = true;
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { binding, entry } = next;
      try {
        const pending = consume(entry);
        if (pending) await pending;
      } catch (cause) {
        binding.revoke(brokenStream(
          "internal",
          "event-consumer-failed",
          `Event ${entry.seq} was lost because its consumer failed`,
          { cause },
        ));
      }
      binding.consumed();
    }
    delivering = false;
  }

  function hookFacade(host: AdapterHookHost): Required<AdapterHookHost> {
    return {
      async invoke(invocation, policy, signal) {
        const binding = current;
        if (invocation.startToken !== binding?.startToken) {
          throw closedChannel();
        }
        return await invokeHook(
          host,
          invocation,
          policy,
          signal,
          binding.closing,
        );
      },
    };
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
      if (!binding || binding.revoked) return { seq: -1 };
      const { startToken } = binding;
      const seq = ++binding.seq;
      binding.unconsumed++;
      queue.push({ binding, entry: { startToken, seq, event } });
      void deliver();
      return binding.receipt(seq);
    },
  };

  return {
    channels: { sink, hooks: host && hookFacade(host) },
    sink,
    limits,
    get current() {
      return current;
    },
    begin,
  };
}
