// SPDX-License-Identifier: LGPL-3.0-only
import { type SessionListInput, sessionListKey } from "./session-lists.ts";
import type { DigestPolicy } from "./native-policies.ts";
import {
  type DigestExecution,
  type DigestIdentity,
  type DigestJob,
  type DigestPriority,
  digestRowFloor,
  type DigestScope,
  type DigestSink,
  type DirtySession,
} from "./native-scheduler-types.ts";
import { ReadyQueue } from "./ready-queue.ts";
const rank: Record<DigestPriority, number> = {
  interactive: 0,
  attention: 1,
  visible: 2,
  background: 3,
};
interface Pending {
  optional: boolean;
  job: DigestJob;
  priority: DigestPriority;
  readyAt: number;
  order: number;
  changed: boolean;
  active: boolean;
}
interface Turn {
  optional(): boolean;
  priority(): number;
  order: number;
  signal: AbortSignal;
  resume(): Promise<void>;
  finishing(): boolean;
}
interface Lifetime {
  signal: AbortSignal;
  done: Promise<void>;
  reading(): boolean;
  priority(): number;
  running(): boolean;
  optional(): boolean;
  preempt?: Pick<AbortController, "abort">;
}
export interface DigestJobOrderKey {
  optional: boolean;
  membership: number;
  priority: number;
  readyAt: number;
  updated: number;
  order: number;
}

/** Strict weak ordering for queued digest jobs:
 * 1. Required (`optional: false`) before optional (`optional: true`).
 * 2. High/selected membership (`0`) before normal membership (`1`).
 * 3. Higher effective priority (`interactive < attention < visible < background`).
 * 4. Earliest dispatch epoch (`readyAt`) so unfinished, backed-off, and newly
 *    re-enqueued jobs rotate behind peers already waiting in the same tier.
 * 5. Newest `updated` within the same dispatch epoch, then insertion `order`. */
export function compareDigestJobOrder(
  a: DigestJobOrderKey,
  b: DigestJobOrderKey,
): boolean {
  if (a.optional !== b.optional) return !a.optional;
  if (a.membership !== b.membership) return a.membership < b.membership;
  if (a.priority !== b.priority) return a.priority < b.priority;
  if (a.readyAt !== b.readyAt) return a.readyAt < b.readyAt;
  if (a.updated !== b.updated) return a.updated > b.updated;
  return a.order < b.order;
}

/** Decayed least-squares fit of step work = fixed + rows x per-row cost.
 * Only per-row cost limits the quota; a fixed proof/commit/publication cost is
 * paid once per step, so shrinking rows would only repeat it more often. */
export class DigestRowCost {
  #n = 0;
  #x = 0;
  #y = 0;
  #xx = 0;
  #xy = 0;
  constructor(readonly decay = 0.8) {}
  observe(rows: number, workms: number): void {
    if (!Number.isFinite(workms) || workms < 0 || rows < 0) return;
    this.#n = this.#n * this.decay + 1;
    this.#x = this.#x * this.decay + rows;
    this.#y = this.#y * this.decay + workms;
    this.#xx = this.#xx * this.decay + rows * rows;
    this.#xy = this.#xy * this.decay + rows * workms;
  }
  /** Milliseconds per examined row, or undefined before rows vary. */
  get perRow(): number | undefined {
    if (!this.#n) return undefined;
    const x = this.#x / this.#n, y = this.#y / this.#n;
    const variance = this.#xx / this.#n - x * x;
    if (variance < 1) return x >= 1 ? y / x : undefined;
    return Math.max(0, (this.#xy / this.#n - x * y) / variance);
  }
  get fixed(): number | undefined {
    const perRow = this.perRow;
    if (perRow === undefined) return undefined;
    return Math.max(0, (this.#y - perRow * this.#x) / this.#n);
  }
  quota(policy: Pick<DigestPolicy, "batch" | "slicems">): number {
    const perRow = this.perRow;
    if (!perRow) return policy.batch;
    return Math.min(
      policy.batch,
      Math.max(digestRowFloor(policy), Math.floor(policy.slicems / perRow)),
    );
  }
}
/** One cooperative executor. Waiting lifetimes have no executing turn. */
export class DigestScheduler {
  #sinks = new Map<string, DigestSink>();
  #pending = new Map<string, Pending>();
  #scopes = new Map<string, DigestScope>();
  #pendingPages = false;
  #visibleSessions = new Set<string>();
  #visibleDirectories = new Set<string>();
  #interactive = new Set<string>();
  #controller = new AbortController();
  #executing?: Promise<boolean>;
  #dispatch = 0;
  #order = 0;
  #stopping?: Promise<void>;
  #ready = new Set<Turn>();
  #turns = new ReadyQueue<Turn>((a, b) =>
    (a.signal.aborted ? -1 : a.priority()) <
      (b.signal.aborted ? -1 : b.priority()) ||
    (a.signal.aborted ? -1 : a.priority()) ===
          (b.signal.aborted ? -1 : b.priority()) && a.order < b.order
  );
  #idleTurns = new ReadyQueue<Turn>((a, b) =>
    a.priority() < b.priority() ||
    a.priority() === b.priority() && a.order < b.order
  );
  #finishing = new ReadyQueue<Turn>((a, b) =>
    (a.signal.aborted ? -1 : a.priority()) <
      (b.signal.aborted ? -1 : b.priority()) ||
    (a.signal.aborted ? -1 : a.priority()) ===
          (b.signal.aborted ? -1 : b.priority()) && a.order < b.order
  );
  #jobs = new ReadyQueue<Pending>((a, b) =>
    compareDigestJobOrder(
      {
        optional: a.optional,
        membership: this.#membership(a),
        priority: this.#priority(a),
        readyAt: a.readyAt,
        updated: a.job.updated,
        order: a.order,
      },
      {
        optional: b.optional,
        membership: this.#membership(b),
        priority: this.#priority(b),
        readyAt: b.readyAt,
        updated: b.job.updated,
        order: b.order,
      },
    )
  );
  #viewers = true;
  #cost = new DigestRowCost();
  #lifetimes = new Set<Lifetime>();
  #errors: unknown[] = [];
  #backoffs = new Set<Promise<void>>();
  #dutyUntil = 0;
  #dutyWait?: AbortController;
  #changed = Promise.withResolvers<void>();
  #idleUntil = -Infinity;
  #idleWait?: AbortController;
  #batches = 0;
  // Only a returned optional slot can admit a capacity waiter. Generic change
  // signals (including its own duty timer) would make waiting execute.
  #capacity = Promise.withResolvers<void>();
  #lists = new Map<string, Promise<void>>();
  #discovering = false;
  #discovered = false;
  #discoveryRevision = 0;
  discoveryChanged(): void {
    this.#discoveryRevision++;
    this.#discovered = false;
    this.#wake();
  }
  discoveryComplete(): void {
    this.#discoveryRevision++;
    this.#discovered = true;
    this.#wake();
  }
  /** One typed, idle-class successor per demanded list boundary, not a session ID. */
  prefetchList(
    input: SessionListInput,
    read: (signal: AbortSignal, execution: DigestExecution) => Promise<void>,
  ): void {
    const key = sessionListKey(input);
    if (this.#lists.has(key)) return;
    const task = this.execute(
      async (signal, execution) => {
        await read(signal, execution);
      },
      this.#controller.signal,
      "attention",
      true,
      false,
      true,
    )
      .catch((error) => {
        if (!this.#controller.signal.aborted) this.#errors.push(error);
      }).finally(() => {
        if (this.#lists.get(key) === task) this.#lists.delete(key);
      });
    this.#lists.set(key, task);
  }
  constructor(
    readonly policy: DigestPolicy,
    readonly resources: {
      freeMemory(): number;
      sleep(ms: number, signal: AbortSignal): Promise<void>;
      now?: () => number;
      wake?(): void;
      discover?(
        signal: AbortSignal,
        execution: DigestExecution,
      ): Promise<boolean>;
    },
  ) {}
  #now(): number {
    return this.resources.now?.() ?? performance.now();
  }
  #wake(): void {
    const changed = this.#changed;
    this.#changed = Promise.withResolvers<void>();
    changed.resolve();
    this.resources.wake?.();
  }
  register(sink: DigestSink): void {
    if (this.#controller.signal.aborted || this.#sinks.has(sink.identity)) {
      throw new Error("Duplicate or stopped digest sink");
    }
    this.#sinks.set(sink.identity, sink);
  }
  #key(job: DigestIdentity): string {
    return JSON.stringify([job.provider, job.sessionID, job.projection]);
  }
  enqueue(
    identity: DigestIdentity,
    priority: DigestPriority,
    dirty?: DirtySession,
    optional = true,
  ): void {
    if (this.#controller.signal.aborted) return;
    if (!this.#sinks.has(identity.provider)) {
      throw new Error("Unknown digest sink");
    }
    const key = this.#key(identity), pending = this.#pending.get(key);
    if (pending) {
      if (identity.backfill === "high") pending.job.backfill = "high";
      if (!optional) pending.optional = false;
      if (rank[priority] < rank[pending.priority]) pending.priority = priority;
      if (identity.directory !== undefined) {
        pending.job.directory = identity.directory;
      }
      pending.job.updated = Math.max(pending.job.updated, identity.updated);
      pending.job.revision = Math.max(
        pending.job.revision,
        dirty?.revision ?? 0,
      );
      pending.job.messages = pending.job.messages && dirty?.messages
        ? [...new Set([...pending.job.messages, ...dirty.messages])]
        : undefined;
      if ((pending.job.messages?.length ?? 0) > this.policy.maxpending) {
        pending.job.messages = undefined;
      }
      pending.changed = true;
      if (!pending.active) this.#jobs.add(pending);
      this.#reindexTurns();
    } else {
      const value: Pending = {
        optional,
        job: {
          ...identity,
          revision: dirty?.revision ?? 0,
          messages: dirty?.messages?.length &&
              dirty.messages.length <= this.policy.maxpending
            ? [...new Set(dirty.messages)]
            : undefined,
        },
        priority,
        readyAt: this.#dispatch,
        order: this.#order++,
        changed: false,
        active: false,
      };
      this.#pending.set(key, value);
      this.#jobs.add(value);
    }
    this.#wake();
  }
  promote(identity: DigestIdentity, priority: DigestPriority): boolean {
    const pending = this.#pending.get(this.#key(identity));
    if (!pending) return false;
    if (identity.backfill === "high") pending.job.backfill = "high";
    if (rank[priority] < rank[pending.priority]) pending.priority = priority;
    if (identity.directory !== undefined) {
      pending.job.directory = identity.directory;
    }
    pending.job.updated = Math.max(pending.job.updated, identity.updated);
    if (!pending.active) this.#jobs.add(pending);
    this.#reindexTurns();
    this.#wake();
    return true;
  }
  setScope(owner: string, scope: DigestScope): void {
    if (!this.#controller.signal.aborted) {
      this.#scopes.set(owner, structuredClone(scope));
      this.#viewers = true;
      this.#visibility();
    }
  }
  #visibility(): void {
    this.#pendingPages = [...this.#scopes.values()].some((scope) =>
      scope.pendingPage
    );
    this.#visibleSessions.clear();
    this.#visibleDirectories.clear();
    for (const scope of this.#scopes.values()) {
      for (const id of scope.sessions) this.#visibleSessions.add(id);
      if (scope.directory !== undefined) {
        this.#visibleDirectories.add(scope.directory);
      }
    }
    for (const pending of this.#pending.values()) {
      if (!pending.active) this.#jobs.add(pending);
    }
    this.#reindexTurns();
    this.#wake();
  }
  #reindexTurns(): void {
    for (const turn of this.#ready) this.#indexTurn(turn);
  }
  #indexTurn(turn: Turn): void {
    this.#unindexTurn(turn);
    (turn.finishing() || turn.signal.aborted
      ? this.#finishing
      : turn.optional()
      ? this.#idleTurns
      : this.#turns).add(turn);
  }
  #unindexTurn(turn: Turn): void {
    this.#turns.delete(turn);
    this.#idleTurns.delete(turn);
    this.#finishing.delete(turn);
  }
  /** Presence is independent of scope: even an empty welcome view is a viewer. */
  viewers(active: boolean): void {
    this.#viewers = active;
    this.#pauseDisconnected();
    this.#reindexTurns();
    this.#wake();
  }
  /** A dependency owner changed a queued continuation's inherited priority. */
  reconsider(): void {
    this.#reindexTurns();
    this.#wake();
  }
  /** Serving-isolate reduction/encoding belongs to the same background duty bill. */
  charge(elapsed: number): void {
    if (!Number.isFinite(elapsed) || elapsed < 0) {
      throw new TypeError("Invalid digest work measurement");
    }
    this.#dutyUntil = Math.max(this.#now(), this.#dutyUntil) +
      elapsed * (1 / this.policy.cpu - 1);
    this.#sleepDuty();
  }
  /** Client ingress, independent of executing pressure and passive acknowledgements. */
  requested(elapsed = 0): void {
    if (this.#controller.signal.aborted) return;
    this.#idleUntil = this.#now() + Math.max(0, this.policy.idlems - elapsed);
    this.#sleepIdle();
    this.#wake();
  }
  #sleepIdle(now = this.#now()): void {
    if (this.#idleWait || this.#controller.signal.aborted) return;
    const remaining = this.#idleUntil - now;
    if (remaining <= 0) return;
    const controller = this.#idleWait = new AbortController();
    void this.resources.sleep(
      remaining,
      AbortSignal.any([controller.signal, this.#controller.signal]),
    ).catch((error) => {
      if (!controller.signal.aborted && !this.#controller.signal.aborted) {
        this.#errors.push(error);
      }
    }).finally(() => {
      if (this.#idleWait === controller) this.#idleWait = undefined;
      this.#wake();
    });
  }
  #pauseDisconnected(): void {
    if (!this.#viewers && !this.policy.background) {
      for (const life of this.#lifetimes) {
        if (life.optional()) {
          life.preempt?.abort(new DOMException("No viewers", "AbortError"));
        }
      }
    }
  }
  release(owner: string): void {
    this.#scopes.delete(owner);
    this.#viewers = this.#scopes.size > 0;
    this.#interactive.delete(owner);
    this.#visibility();
    this.#pauseDisconnected();
  }
  interactive(owner: string, active: boolean): void {
    if (active && !this.#controller.signal.aborted) {
      this.#interactive.add(owner);
    } else this.#interactive.delete(owner);
    this.#wake();
  }
  get queued(): number {
    return this.#pending.size;
  }
  get executing(): number {
    return [...this.#lifetimes].filter((life) => life.running()).length;
  }
  get waitReason(): string | undefined {
    if (!this.#viewers && !this.policy.background) {
      return "paused with no viewers";
    }
    if (this.#now() < this.#idleUntil) return "waiting for idle clients";
    if (this.#pendingPages) return "waiting for the current page";
    if (this.#interactive.size) return "queued behind current work";
    if (this.resources.freeMemory() < this.policy.memoryreserve) {
      return "paused for memory capacity";
    }
    if (this.#dutyUntil > this.#now()) {
      return "waiting for the background work budget";
    }
    return undefined;
  }
  #priority(pending: Pending): number {
    // An admitted slice drains its bounded commit/publication and I/O cleanup.
    // Only its source-free cursor is parked, never a permission or credit.
    if ((!this.#viewers || this.#pendingPages) && pending.active) {
      return Math.min(rank[pending.priority], rank.attention);
    }
    const priority = rank[pending.priority];
    if (
      pending.job.backfill === "high" ||
      this.#visibleSessions.has(pending.job.sessionID)
    ) {
      return Math.min(priority, rank.attention);
    }
    return priority > rank.visible &&
        pending.job.directory !== undefined &&
        this.#visibleDirectories.has(pending.job.directory)
      ? rank.visible
      : priority;
  }
  #membership(pending: Pending): number {
    return pending.optional &&
        pending.job.backfill !== "high" &&
        !this.#visibleSessions.has(pending.job.sessionID) &&
        rank[pending.priority] !== rank.interactive
      ? 1
      : 0;
  }
  execute<T>(
    run: (signal: AbortSignal, execution: DigestExecution) => Promise<T>,
    signal: AbortSignal,
    priority: DigestPriority | (() => DigestPriority) = "interactive",
    interruptible = false,
    finishing: boolean | (() => boolean) = false,
    optional = false,
    promotion?: AbortSignal,
  ): Promise<T> {
    if (signal.aborted || this.#controller.signal.aborted) {
      return Promise.reject(signal.reason ?? this.#controller.signal.reason);
    }
    const current = () =>
      typeof priority === "function" ? priority() : priority;
    if (current() === "interactive") {
      this.#dutyWait?.abort();
    }
    return interruptible && typeof priority === "string" &&
        priority !== "interactive"
      ? this.#read(run, signal, priority, optional, finishing, promotion)
      : this.#job(
        run,
        signal,
        () => rank[current()],
        undefined,
        finishing,
        optional,
      );
  }
  /** Only explicitly revocable read callbacks may restart after I/O preemption. */
  async #read<T>(
    run: (signal: AbortSignal, execution: DigestExecution) => Promise<T>,
    signal: AbortSignal,
    priority: DigestPriority,
    optional: boolean,
    finishing: boolean | (() => boolean),
    promotion?: AbortSignal,
  ): Promise<T> {
    const publishing = () =>
      typeof finishing === "function" ? finishing() : finishing;
    const speculative = () => !promotion?.aborted;
    while (true) {
      signal.throwIfAborted();
      this.#controller.signal.throwIfAborted();
      const slice = new AbortController();
      let admitted = false;
      try {
        return await this.#job(
          async (signal, execution) => {
            if (optional) {
              while (speculative() && this.#batches >= this.policy.parallel) {
                await (promotion
                  ? this.#waitForBatchOrDemand(execution, promotion)
                  : execution.wait(this.#capacity.promise));
                signal.throwIfAborted();
              }
              if (speculative()) {
                this.#batches++;
                admitted = true;
              }
            }
            try {
              const value = await run(signal, execution);
              signal.throwIfAborted();
              return value;
            } finally {
              if (admitted) this.#returnBatch();
            }
          },
          AbortSignal.any([signal, slice.signal]),
          () => rank[speculative() ? priority : "interactive"],
          {
            abort: (reason) => {
              // Acquisition may restart; an acquired result already entering
              // publication must finish under the same caller lifetime.
              if (!publishing() && speculative()) slice.abort(reason);
            },
          },
          () => publishing() || admitted,
          optional,
          promotion,
        );
      } catch (error) {
        if (
          !slice.signal.aborted || signal.aborted ||
          this.#controller.signal.aborted
        ) throw error;
      }
    }
  }
  async #waitForBatchOrDemand(
    execution: DigestExecution,
    promotion: AbortSignal,
  ): Promise<void> {
    // A consumer can promote while waiting for another optional batch to drain.
    const demanded = Promise.withResolvers<void>();
    const promote = () => demanded.resolve();
    promotion.addEventListener("abort", promote, { once: true });
    try {
      await execution.wait(
        Promise.race([this.#capacity.promise, demanded.promise]),
      );
    } finally {
      promotion.removeEventListener("abort", promote);
    }
  }
  #returnBatch(): void {
    this.#batches--;
    const capacity = this.#capacity;
    this.#capacity = Promise.withResolvers<void>();
    capacity.resolve();
    this.#wake();
  }
  /** The I/O-permission owner requests preemption only when a read needs it. */
  interruptIO(signal?: AbortSignal): void {
    for (const life of this.#lifetimes) {
      if (
        (signal ? life.signal === signal : life.reading()) &&
        life.priority() > rank.interactive
      ) {
        life.preempt?.abort(
          new DOMException("Essential digest I/O demand", "AbortError"),
        );
      }
    }
  }
  #job<T>(
    run: (signal: AbortSignal, execution: DigestExecution) => Promise<T>,
    signal: AbortSignal,
    priority: () => number,
    preempt?: Pick<AbortController, "abort">,
    finishing: boolean | (() => boolean) = false,
    optional = false,
    promotion?: AbortSignal,
  ): Promise<T> {
    const combined = AbortSignal.any([signal, this.#controller.signal]);
    const result = Promise.withResolvers<T>(),
      settled = Promise.withResolvers<void>();
    let waitKind: "readiness" | "io" | undefined;
    const lifetime = {
      signal: combined,
      done: settled.promise,
      priority,
      optional: () => optional && !promotion?.aborted,
      preempt,
      reading: () => waitKind === "io",
      running: () => phase === "running",
    };
    this.#lifetimes.add(lifetime);
    let phase: "queued" | "running" | "waiting" | "done" = "queued",
      started = false;
    let turn: Turn | undefined,
      released: PromiseWithResolvers<void> | undefined;
    let at = 0, workms = 0, rows: number | undefined;
    const release = (next: typeof phase) => {
      if (phase === "running") {
        const elapsed = Math.max(0, this.#now() - at);
        workms += elapsed;
        if (priority() > rank.interactive && !combined.aborted) {
          this.#dutyUntil = Math.max(this.#now(), this.#dutyUntil) +
            elapsed * (1 / this.policy.cpu - 1);
          this.#sleepDuty();
        }
      }
      phase = next;
      released?.resolve();
      released = undefined;
    };
    const finish = () => {
      release("done");
      if (turn) {
        this.#ready.delete(turn);
        this.#unindexTurn(turn);
      }
      combined.removeEventListener("abort", cancel);
      promotion?.removeEventListener("abort", promote);
      this.#lifetimes.delete(lifetime);
      settled.resolve();
      this.#wake();
    };
    const queue = (resume: () => void) => {
      phase = "queued";
      turn = {
        optional: lifetime.optional,
        finishing: () =>
          typeof finishing === "function" ? finishing() : finishing,
        priority,
        order: this.#order++,
        signal: combined,
        resume: () => {
          turn = undefined;
          phase = "running";
          at = this.#now();
          released = Promise.withResolvers<void>();
          const current = released.promise;
          resume();
          return current;
        },
      };
      this.#ready.add(turn);
      this.#indexTurn(turn);
      this.#wake();
    };
    const cancel = () => {
      if (turn) this.#indexTurn(turn);
      if (!started) {
        result.reject(combined.reason);
        finish();
      }
      this.#wake();
    };
    const promote = () => {
      if (turn) this.#indexTurn(turn);
      this.#dutyWait?.abort();
      this.#wake();
    };
    const suspend = async <U>(
      value: PromiseLike<U>,
      kind: "readiness" | "io",
      join = false,
      discard?: (value: U) => void,
    ): Promise<U> => {
      if (phase !== "running") {
        throw new Error("Digest wait requires its executing turn");
      }
      let settled = false;
      let disposed = false;
      let resolved: { value: U } | undefined;
      const dispose = () => {
        if (disposed || !resolved) return;
        disposed = true;
        discard?.(resolved.value);
      };
      const ready = Promise.withResolvers<{ value: U } | { error: unknown }>();
      const abort = () => {
        if (settled) return;
        settled = true;
        ready.resolve({ error: combined.reason });
      };
      if (!join) combined.addEventListener("abort", abort, { once: true });
      void Promise.resolve(value).then(
        (v) => {
          resolved = { value: v };
          if (settled) {
            dispose();
            return;
          }
          settled = true;
          ready.resolve({ value: v });
        },
        (error) => {
          if (settled) return;
          settled = true;
          ready.resolve({ error });
        },
      );
      if (!join && combined.aborted) abort();
      waitKind = kind;
      release("waiting");
      const outcome = await ready.promise;
      combined.removeEventListener("abort", abort);
      const admitted = Promise.withResolvers<void>();
      queue(() => admitted.resolve());
      await admitted.promise;
      waitKind = undefined;
      if (!join && combined.aborted) {
        dispose();
        combined.throwIfAborted();
      }
      if ("error" in outcome) {
        dispose();
        throw outcome.error;
      }
      return outcome.value;
    };
    const measuredWork = () =>
      workms + (phase === "running" ? Math.max(0, this.#now() - at) : 0);
    const execution: DigestExecution = {
      get priority() {
        return (Object.keys(rank) as DigestPriority[]).find((value) =>
          rank[value] === priority()
        )!;
      },
      get workms() {
        return measuredWork();
      },
      get examined() {
        return rows;
      },
      rows: (count) => {
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new TypeError("Invalid digest row count");
        }
        rows = (rows ?? 0) + count;
      },
      wait: (value, kind = "readiness", discard) =>
        suspend(value, kind, false, discard),
      join: (value) => suspend(value, "io", true),
      charge: (elapsed) => {
        if (!Number.isFinite(elapsed) || elapsed < 0) {
          throw new TypeError("Invalid digest work measurement");
        }
        workms += elapsed;
        if (priority() > rank.interactive && !this.#controller.signal.aborted) {
          this.#dutyUntil = Math.max(this.#now(), this.#dutyUntil) +
            elapsed * (1 / this.policy.cpu - 1);
          this.#sleepDuty();
        }
      },
    };
    combined.addEventListener("abort", cancel, { once: true });
    promotion?.addEventListener("abort", promote, { once: true });
    queue(() => {
      started = true;
      let task: Promise<T>;
      try {
        combined.throwIfAborted();
        task = run(combined, execution);
      } catch (error) {
        task = Promise.reject(error);
      }
      void task.then(result.resolve, result.reject).finally(finish);
    });
    return result.promise;
  }
  #sleepDuty(now = this.#now()): void {
    const remaining = this.#dutyUntil - now;
    if (this.#dutyWait || this.#controller.signal.aborted || remaining <= 0) {
      return;
    }
    const controller = this.#dutyWait = new AbortController();
    void this.resources.sleep(
      remaining,
      AbortSignal.any([controller.signal, this.#controller.signal]),
    ).then(() => {}, (error) => {
      if (!controller.signal.aborted && !this.#controller.signal.aborted) {
        this.#errors.push(error);
      }
    }).finally(() => {
      if (this.#dutyWait === controller) this.#dutyWait = undefined;
      this.#wake();
    });
  }
  #eligible(priority: number, signal?: AbortSignal, optional = false): boolean {
    if (signal?.aborted) return true; // Canceled continuations still join their cleanup.
    // A gate and its wake timer share one observation. Re-reading the clock
    // while arming can cross the deadline and park work with no future wake.
    const now = this.#now();
    if (optional) {
      if ((!this.#viewers && !this.policy.background) || this.#pendingPages) {
        return false;
      }
      if (now < this.#idleUntil) {
        this.#sleepIdle(now);
        return false;
      }
    }
    if (priority === rank.interactive) return true;
    if (this.#controller.signal.aborted) return false;
    if (this.#dutyUntil > now) {
      this.#sleepDuty(now);
      return false;
    }
    return !this.#interactive.size &&
      this.resources.freeMemory() >= this.policy.memoryreserve;
  }
  tick(): Promise<boolean> {
    return this.#executing ??= this.#tick().finally(() => {
      this.#executing = undefined;
    });
  }
  async #tick(): Promise<boolean> {
    if (this.#errors.length) throw this.#errors.shift();
    let turn = this.#turns.peek();
    if (turn && !this.#eligible(turn.priority(), turn.signal)) {
      turn = undefined;
    }
    const idleTurn = this.#idleTurns.peek();
    if (
      idleTurn && !turn &&
      this.#eligible(idleTurn.priority(), idleTurn.signal, true)
    ) turn = idleTurn;
    const finishing = this.#finishing.peek();
    if (
      finishing &&
      (!turn || finishing.signal.aborted ||
        finishing.priority() < turn.priority() ||
        finishing.priority() === turn.priority() &&
          finishing.order < turn.order)
    ) turn = finishing;
    const next = this.#controller.signal.aborted
      ? undefined
      : this.#jobs.peek();
    if (
      next &&
      (!next.optional || this.#batches < this.policy.parallel) &&
      (!turn ||
        !turn.signal.aborted &&
          (next.optional !== turn.optional() && !turn.finishing()
            ? !next.optional
            : this.#priority(next) < turn.priority())) &&
      this.#eligible(this.#priority(next), undefined, next.optional)
    ) {
      const pending = next;
      // Admission belongs to this batch, even if later demand upgrades its key.
      const optional = pending.optional;
      const slice = new AbortController();
      let failed = false;
      pending.active = true;
      if (optional) this.#batches++;
      this.#jobs.delete(pending);
      this.#dispatch++;
      pending.changed = false;
      void this.#job(
        async (signal, execution) => {
          const quota = this.#cost.quota(this.policy);
          const cursor = await this.#sinks.get(pending.job.provider)!.step(
            structuredClone(pending.job),
            { rows: quota, until: this.#now() + this.policy.slicems },
            signal,
            execution,
          );
          // Adapt the next row quota to observed executing work, not I/O waits.
          this.#cost.observe(execution.examined ?? quota, execution.workms);
          signal.throwIfAborted();
          if (pending.changed || cursor !== undefined) {
            if (cursor) pending.job.cursor = cursor;
            else delete pending.job.cursor;
          } else this.#pending.delete(this.#key(pending.job));
        },
        AbortSignal.any([this.#controller.signal, slice.signal]),
        () => this.#priority(pending),
        slice,
        () => pending.active,
        optional,
      ).catch((error) => {
        if (!this.#controller.signal.aborted && !slice.signal.aborted) {
          failed = true;
          this.#errors.push(error);
        }
      }).finally(() => {
        if (optional) this.#returnBatch();
        if (failed && !this.#controller.signal.aborted) {
          // Only this identity waits after failure. Its backoff cannot suspend
          // the dispatcher or consume execution needed by essential callers.
          const backoff = this.resources.sleep(
            this.policy.retryms,
            this.#controller.signal,
          ).catch((error) => {
            if (!this.#controller.signal.aborted) this.#errors.push(error);
          }).finally(() => {
            pending.active = false;
            if (this.#pending.has(this.#key(pending.job))) {
              pending.readyAt = ++this.#dispatch;
              this.#jobs.add(pending);
            }
            this.#backoffs.delete(backoff);
            this.#wake();
          });
          this.#backoffs.add(backoff);
        } else {
          pending.active = false;
          if (this.#pending.has(this.#key(pending.job))) {
            pending.readyAt = ++this.#dispatch;
            this.#jobs.add(pending);
          }
        }
        this.#wake();
      });
      return await this.#tick();
    }
    if (!turn) {
      if (
        !this.#pending.size && !this.#lists.size && !this.#discovering &&
        !this.#discovered && this.resources.discover &&
        !this.#controller.signal.aborted
      ) {
        this.#discovering = true;
        const revision = this.#discoveryRevision;
        void this.execute(
          async (signal, execution) => {
            // Demand may arrive after this source-free discovery turn was queued.
            if (this.#discovered) return false;
            if (this.#pending.size || this.#lists.size) return true;
            return await this.resources.discover!(signal, execution);
          },
          this.#controller.signal,
          "background",
          true,
          false,
          true,
        ).then((more) => {
          if (revision === this.#discoveryRevision) this.#discovered = !more;
        }, (error) => {
          if (!this.#controller.signal.aborted) this.#errors.push(error);
          this.#discovered = true;
        }).finally(() => {
          this.#discovering = false;
          this.#wake();
        });
        return await this.#tick();
      }
      return false;
    }
    this.#ready.delete(turn);
    this.#unindexTurn(turn);
    await turn.resume();
    return true;
  }
  stop(): Promise<void> {
    return this.#stopping ??= this.#stop();
  }
  async #stop(): Promise<void> {
    this.#controller.abort();
    this.#dutyWait?.abort();
    this.#idleWait?.abort();
    const errors: unknown[] = [];
    try {
      await this.#executing;
    } catch (error) {
      errors.push(error);
    }
    while (this.#lifetimes.size) {
      try {
        const changed = this.#changed.promise;
        if (await this.tick()) continue;
        await changed;
      } catch (error) {
        errors.push(error);
      }
    }
    await Promise.allSettled([...this.#backoffs]);
    for (const sink of this.#sinks.values()) {
      try {
        await sink.close();
      } catch (error) {
        errors.push(error);
      }
    }
    this.#pending.clear();
    this.#scopes.clear();
    this.#visibleSessions.clear();
    this.#visibleDirectories.clear();
    this.#interactive.clear();
    this.#sinks.clear();
    if (errors.length) {
      throw new AggregateError(errors, "Digest shutdown failed");
    }
  }
}
