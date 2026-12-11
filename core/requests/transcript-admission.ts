// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestProgress, ServerFrame, ViewLease } from "@otk/protocol";

interface SocketDemand {
  connection: string;
  /** The caller combines the receipt's cancellation with the socket lifetime. */
  signal: AbortSignal;
}

export interface TranscriptDemand extends SocketDemand {
  sessionID: string;
  variant: string;
  view?(): Pick<ViewLease, "selected" | "attentionWatermark"> | undefined;
}

interface BackgroundDemand extends SocketDemand {
  method: string;
  variant: string;
  /** A connection-owned lease replaces state in arrival order. */
  ordered?: boolean;
}

export type TranscriptAdmissionDemand = TranscriptDemand | BackgroundDemand;

/** T' seam: supply the lane decision and capacities, not a second queue. */
export interface TranscriptAdmissionPolicy<Lane extends string> {
  /** Classify from current server facts; return a lane listed in slots. */
  classify(demand: TranscriptAdmissionDemand): Lane;
  /** The reserved lane whose receipt may be admitted synchronously. */
  readonly current: Lane;
  /** Admission order, with reserved lanes before background lanes. */
  readonly slots: readonly {
    readonly lane: Lane;
    readonly capacity: number;
    readonly reserved?: boolean;
  }[];
}

interface Delivery {
  progress(value: RequestProgress): void;
  publish(frame: Extract<ServerFrame, { t: "load.chunk" }>): void;
}
export type ReadScheduleEvent = "queued" | "re-ranked" | "granted" | "settled";

export interface ReadDelivery<Lane> extends Delivery {
  schedule?(
    event: ReadScheduleEvent,
    classification: Lane,
    previousClassification?: Lane,
  ): void;
}

/** L seam: the admitted handler still owns serving turns and I/O settlement. */
type Run<Lane> = (
  signal: AbortSignal,
  lane: Lane,
  delivery: Delivery,
) => Promise<unknown>;

interface Consumer<Lane> {
  admit(): void;
  abort(): void;
  close(): void;
  result: PromiseWithResolvers<unknown>;
  delivery?: ReadDelivery<Lane>;
}

interface Read<Lane> {
  target: string;
  key: string | number;
  demand: TranscriptAdmissionDemand;
  run: Run<Lane>;
  consumers: Set<Consumer<Lane>>;
  controller: AbortController;
  running: boolean;
  classification?: Lane;
}

interface Target<Lane> {
  queue: Map<Read<Lane>["key"], Read<Lane>>;
  tail?: Read<Lane>;
}

/** Part S's single no-refusal queue for bodies, metadata and lease updates. */
export class TranscriptAdmission<Lane extends string> {
  #targets = new Map<string, Target<Lane>>();
  #busy = new Set<string>();
  #holds = new Map<string, Set<() => boolean>>();
  #jobs = new Set<Promise<void>>();
  #serial = 0;
  #active = new Map<Lane, number>();
  #scheduled?: ReturnType<typeof setTimeout>;

  constructor(readonly policy: TranscriptAdmissionPolicy<Lane>) {}

  /** Reclassify queued heads without waiting for a permit to be released. */
  factsChanged(): void {
    this.#schedule();
  }

  /** A foreground acceptance can precede queued background without owning a slot. */
  holdBackground(
    connection: string,
    signal: AbortSignal,
    active?: () => boolean,
  ): () => void {
    if (signal.aborted) return () => {};
    const holds = this.#holds.get(connection) ?? new Set<() => boolean>();
    const held = () => active?.() ?? true;
    this.#holds.set(connection, holds);
    holds.add(held);
    const release = () => {
      if (!holds.delete(held)) return;
      signal.removeEventListener("abort", release);
      if (!holds.size) this.#holds.delete(connection);
      this.#schedule();
    };
    signal.addEventListener("abort", release, { once: true });
    return release;
  }

  #held(demand: TranscriptAdmissionDemand, lane: Lane): boolean {
    const holds = this.#holds.get(demand.connection);
    if (
      !holds || lane === this.policy.current ||
      this.policy.slots.some((slot) => slot.lane === lane && slot.reserved)
    ) {
      return false;
    }
    for (const active of holds) if (active()) return true;
    return false;
  }

  read(
    demand: TranscriptDemand,
    admit: () => void,
    run: Run<Lane>,
    delivery?: ReadDelivery<Lane>,
  ): Promise<unknown> {
    const key = JSON.stringify([
      "transcript",
      demand.connection,
      demand.sessionID,
    ]);
    return this.#enqueue(key, demand, false, admit, run, delivery);
  }

  background(
    demand: BackgroundDemand,
    admit: () => void,
    run: Run<Lane>,
    delivery?: ReadDelivery<Lane>,
  ): Promise<unknown> {
    const key = JSON.stringify([
      "background",
      demand.connection,
      demand.method,
      demand.ordered ? null : demand.variant,
    ]);
    return this.#enqueue(key, demand, !!demand.ordered, admit, run, delivery);
  }

  #enqueue(
    key: string,
    demand: TranscriptAdmissionDemand,
    ordered: boolean,
    admit: () => void,
    run: Run<Lane>,
    delivery?: ReadDelivery<Lane>,
  ): Promise<unknown> {
    demand.signal.throwIfAborted();
    let target = this.#targets.get(key);
    if (!target) this.#targets.set(key, target = { queue: new Map() });
    // A, B, A is three writes to a socket's demand, not two. Only adjacent
    // equal lease updates can share execution, even while A is still running.
    let read = !ordered
      ? target.queue.get(demand.variant)
      : target.tail?.demand.variant === demand.variant
      ? target.tail
      : undefined;
    if (
      !read || read.controller.signal.aborted ||
      read.running && this.#holds.has(demand.connection) &&
        this.#held(demand, this.policy.classify(demand))
    ) {
      // A replacement for an aborted body joins at the tail, not at the
      // canceled read's position ahead of already queued cursors. A new held
      // consumer also queues rather than borrowing a running read's grant.
      if (read && !ordered) target.queue.delete(read.key);
      read = {
        target: key,
        key: ordered ? ++this.#serial : demand.variant,
        demand,
        run,
        consumers: new Set(),
        controller: new AbortController(),
        running: false,
      };
      target.queue.set(read.key, read);
      if (ordered) target.tail = read;
    }
    const joined = read;
    const result = Promise.withResolvers<unknown>();
    let notified = false;
    const consumer: Consumer<Lane> = {
      admit,
      result,
      delivery,
      close: () => {
        demand.signal.removeEventListener("abort", consumer.abort);
        if (!notified && joined.classification !== undefined) {
          notified = true;
          delivery?.schedule?.("settled", joined.classification);
        }
      },
      abort: () => {
        consumer.close();
        joined.consumers.delete(consumer);
        result.reject(demand.signal.reason);
        if (!joined.consumers.size) {
          joined.controller.abort(demand.signal.reason);
          if (!joined.running) this.#remove(joined);
          this.#schedule();
        }
      },
    };
    joined.consumers.add(consumer);
    demand.signal.addEventListener("abort", consumer.abort, { once: true });
    if (joined.running) this.#deliver(joined, consumer, consumer.admit);
    else {
      const lane = this.policy.classify(joined.demand);
      this.#observeRank(joined, lane, consumer);
      if (lane === this.policy.current) this.#pump(false);
    }
    this.#schedule();
    return result.promise;
  }

  #remove(read: Read<Lane>): void {
    const target = this.#targets.get(read.target);
    if (target?.queue.get(read.key) !== read) return;
    target.queue.delete(read.key);
    if (target.tail === read) {
      target.tail = undefined;
      for (const remaining of target.queue.values()) target.tail = remaining;
    }
    if (!target.queue.size) this.#targets.delete(read.target);
    if (!this.#targets.size) {
      clearTimeout(this.#scheduled);
      this.#scheduled = undefined;
    }
  }

  #deliver(read: Read<Lane>, consumer: Consumer<Lane>, send: () => void) {
    try {
      send();
    } catch (error) {
      consumer.close();
      read.consumers.delete(consumer);
      consumer.result.reject(error);
      if (!read.consumers.size) read.controller.abort(error);
    }
  }

  #schedule() {
    if (this.#scheduled !== undefined || !this.#targets.size) return;
    this.#scheduled = setTimeout(() => {
      this.#scheduled = undefined;
      this.#pump(true);
    }, 0);
  }

  #ready(read: Read<Lane>, lane: Lane): boolean {
    return !this.#busy.has(read.target) && !read.controller.signal.aborted &&
      !this.#held(read.demand, lane);
  }

  #observeRank(read: Read<Lane>, lane: Lane, joining?: Consumer<Lane>): void {
    const previous = read.classification;
    if (lane !== previous) {
      read.classification = lane;
      if (previous !== undefined) {
        for (const consumer of read.consumers) {
          if (consumer !== joining) {
            consumer.delivery?.schedule?.("re-ranked", lane, previous);
          }
        }
      }
    }
    joining?.delivery?.schedule?.("queued", lane);
  }

  #pump(allLanes: boolean) {
    const { current, slots } = this.policy;
    const waiting = new Map<Lane, Read<Lane>[]>(
      slots.map(({ lane }) => [lane, []]),
    );
    for (const [key, target] of this.#targets) {
      if (this.#busy.has(key)) continue;
      const read = target.queue.values().next().value;
      if (read) {
        const lane = this.policy.classify(read.demand);
        this.#observeRank(read, lane);
        waiting.get(lane)!.push(read);
      }
    }
    let reservedWaiting = false;
    for (const { lane, capacity, reserved } of slots) {
      if (!allLanes && lane !== current) continue;
      const isReserved = lane === current || reserved;
      if (!isReserved && reservedWaiting) continue;
      const queue = waiting.get(lane)!;
      for (const read of queue) {
        if ((this.#active.get(lane) ?? 0) >= capacity) break;
        // An admission callback can synchronously cancel or admit another head.
        if (this.#ready(read, lane)) this.#start(read, lane);
      }
      // A held reserved lane cannot stall another reserved lane, but queued
      // reserved work gets first claim before more background work starts.
      if (isReserved) {
        reservedWaiting ||= queue.some((read) => this.#ready(read, lane));
      }
    }
  }

  #start(read: Read<Lane>, lane: Lane) {
    this.#observeRank(read, lane);
    read.running = true;
    this.#busy.add(read.target);
    this.#active.set(lane, (this.#active.get(lane) ?? 0) + 1);
    for (const consumer of read.consumers) {
      consumer.delivery?.schedule?.("granted", lane);
    }
    for (const consumer of read.consumers) {
      this.#deliver(read, consumer, consumer.admit);
    }
    const settle = (ok: boolean, value: unknown) => {
      for (const consumer of read.consumers) {
        consumer.close();
        if (ok) consumer.result.resolve(value);
        else consumer.result.reject(value);
      }
      read.consumers.clear();
      this.#remove(read);
      this.#busy.delete(read.target);
      this.#active.set(lane, this.#active.get(lane)! - 1);
      this.#schedule();
    };
    const job = Promise.resolve().then(() => {
      read.controller.signal.throwIfAborted();
      if (!read.consumers.size) return;
      return read.run(read.controller.signal, lane, {
        progress: (value) => {
          for (const consumer of read.consumers) {
            this.#deliver(
              read,
              consumer,
              () => consumer.delivery?.progress(value),
            );
          }
        },
        publish: (frame) => {
          for (const consumer of read.consumers) {
            this.#deliver(
              read,
              consumer,
              () => consumer.delivery?.publish(frame),
            );
          }
        },
      });
    }).then((result) => settle(true, result), (error) => settle(false, error));
    this.#jobs.add(job);
    void job.finally(() => this.#jobs.delete(job));
  }

  /** Join actual I/O cleanup, not just the detached consumers' promises. */
  async idle(): Promise<void> {
    while (this.#jobs.size) await Promise.all(this.#jobs);
  }
}
