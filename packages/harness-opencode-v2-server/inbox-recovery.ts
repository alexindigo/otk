// SPDX-License-Identifier: LGPL-3.0-only
import {
  errorTag,
  type OpenCodeClient,
  type V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "./client.ts";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import { millis } from "./map.ts";

export const DEFAULT_AUTO_WAKE_GRACE_MS = 8_000;
export const DEFAULT_RETRY_BACKOFF_MS = 30_000;
export const MAX_AUTO_WAKE_ATTEMPTS = 2;
const MAX_ATTEMPT_RECORDS = 1024;

export type NativeInboxItem = Awaited<
  ReturnType<OpenCodeClient["session"]["inbox"]["list"]>
>[number];

export interface AutoWakeInput {
  active: boolean;
  shellBusy: boolean;
  hasPendingAttention: boolean;
  hasRevert: boolean;
  outcome: string | undefined;
  items: readonly NativeInboxItem[];
  now: number;
  graceMs: number;
}

export type AutoWakeDecision =
  | {
    kind: "ineligible";
    reason: "active" | "shell" | "attention" | "revert" | "outcome" | "empty";
  }
  | { kind: "wait"; remainingMs: number; item: NativeInboxItem }
  | { kind: "wake"; item: NativeInboxItem };

export type WakeInboxOutcome = "woken" | "conflict" | "unsupported";

export interface InboxRecoveryPorts {
  client(): V2Client;
  isRunning(sessionID: string): boolean;
  isShellBusy(sessionID: string): boolean;
  hasPendingAttention(sessionID: string): boolean;
  diagnostic(error: unknown): void;
  now?: () => number;
  graceMs?: number;
  retryBackoffMs?: number;
  maxAttempts?: number;
}

const CONFLICT_TAGS = new Set([
  "ConflictError",
  "InboxConflictError",
  "Session.InboxConflictError",
]);

function* errorCauses(error: unknown, limit = 8): Generator<object> {
  const seen = new Set<object>();
  let current: unknown = error;
  while (
    current && typeof current === "object" && seen.size < limit &&
    !seen.has(current)
  ) {
    seen.add(current);
    yield current;
    current = Reflect.get(current, "cause");
  }
}

function httpStatus(error: unknown): number | undefined {
  for (const cause of errorCauses(error)) {
    if (cause instanceof V2HttpFailure) return cause.status;
    if (
      cause instanceof OperationFailure &&
      typeof cause.facts?.status === "number"
    ) {
      return cause.facts.status;
    }
    const status = Reflect.get(cause, "status");
    if (typeof status === "number") return status;
  }
  return undefined;
}

function isMissingSessionError(error: unknown): boolean {
  if (error instanceof V2MissingSession) return true;
  if (errorTag(error) === "SessionNotFoundError") return true;
  for (const cause of errorCauses(error)) {
    if (cause instanceof V2MissingSession) return true;
    if (
      cause instanceof OperationFailure && cause.facts?.sessionAbsent === true
    ) {
      return true;
    }
  }
  return false;
}

function isConflictFailure(error: unknown): boolean {
  const tag = errorTag(error);
  if (tag && CONFLICT_TAGS.has(tag)) return true;
  return httpStatus(error) === 409;
}

function isUnsupportedInboxFailure(error: unknown): boolean {
  if (isMissingSessionError(error)) return false;
  const status = httpStatus(error);
  return status === 404 || status === 405 || status === 501;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Decide whether an idle session's inbox holds a stranded user prompt safe to auto-wake. */
export function selectWakeCandidate(input: AutoWakeInput): AutoWakeDecision {
  if (input.active) return { kind: "ineligible", reason: "active" };
  if (input.shellBusy) return { kind: "ineligible", reason: "shell" };
  if (input.hasPendingAttention) {
    return { kind: "ineligible", reason: "attention" };
  }
  if (input.hasRevert) return { kind: "ineligible", reason: "revert" };
  if (input.outcome !== "succeeded") {
    return { kind: "ineligible", reason: "outcome" };
  }
  const eligible = input.items.filter((item) =>
    item.type === "user" && item.delivery === "steer"
  );
  if (!eligible.length) return { kind: "ineligible", reason: "empty" };
  const item = eligible[0];
  const created = millis(item.time.created);
  const ageMs = created > 0 ? Math.max(0, input.now - created) : 0;
  if (ageMs < input.graceMs) {
    return {
      kind: "wait",
      remainingMs: Math.max(100, input.graceMs - ageMs),
      item,
    };
  }
  return { kind: "wake", item };
}

/** Trigger native execution.wake(sessionID) via inbox delivery transition without creating a message. */
export async function wakeInboxItem(
  client: V2Client,
  sessionID: string,
  item: Pick<NativeInboxItem, "id" | "delivery">,
  options?: { signal?: AbortSignal },
): Promise<WakeInboxOutcome> {
  const signal = options?.signal;
  const effectOp = signal
    ? { signal, beforeEffect: () => Promise.resolve() }
    : undefined;
  const patch = async (delivery: "queue" | "steer"): Promise<void> => {
    const combined = signal
      ? AbortSignal.any([client.signal, signal])
      : client.signal;
    await client.readiness.run(
      combined,
      () =>
        client.effect(
          (api) =>
            api.session.inbox.update({
              sessionID,
              inboxID: item.id,
              delivery,
            }),
          effectOp,
        ),
      "control",
    );
  };
  const steps: readonly ("queue" | "steer")[] = item.delivery === "queue"
    ? ["steer"]
    : item.delivery === "steer"
    ? ["queue", "steer"]
    : [];
  if (!steps.length) return "conflict";
  for (const delivery of steps) {
    try {
      await patch(delivery);
    } catch (error) {
      if (isConflictFailure(error)) return "conflict";
      if (isUnsupportedInboxFailure(error)) return "unsupported";
      throw error;
    }
  }
  return "woken";
}

interface AttemptRecord {
  count: number;
  lastAt: number;
  exhaustedReported?: boolean;
}

/** Bounded self-healing wake coordinator for idle V2 sessions with stranded user inbox items. */
export class V2InboxRecovery {
  readonly #now: () => number;
  readonly #graceMs: number;
  readonly #retryBackoffMs: number;
  readonly #maxAttempts: number;
  #timers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; dueAt: number }
  >();
  #inFlight = new Set<Promise<void>>();
  #activeChecks = new Set<string>();
  #attempts = new Map<string, AttemptRecord>();
  #unsupported = new WeakSet<V2Client>();
  #generation = new AbortController();
  #stopped = false;

  constructor(readonly ports: InboxRecoveryPorts) {
    this.#now = ports.now ?? (() => Date.now());
    this.#graceMs = ports.graceMs ?? DEFAULT_AUTO_WAKE_GRACE_MS;
    this.#retryBackoffMs = ports.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    this.#maxAttempts = ports.maxAttempts ?? MAX_AUTO_WAKE_ATTEMPTS;
  }

  start(): void {
    this.#stopped = false;
    if (this.#generation.signal.aborted) {
      this.#generation = new AbortController();
    }
  }

  observe(sessionID: string, items: readonly NativeInboxItem[]): void {
    if (this.#stopped) return;
    const eligible = items.filter((item) =>
      item.type === "user" && item.delivery === "steer"
    );
    if (
      !eligible.length ||
      this.ports.isRunning(sessionID) ||
      this.ports.isShellBusy(sessionID) ||
      this.ports.hasPendingAttention(sessionID)
    ) {
      this.cancel(sessionID);
      return;
    }
    const created = millis(eligible[0].time.created);
    const ageMs = created > 0 ? Math.max(0, this.#now() - created) : 0;
    this.#arm(sessionID, Math.max(0, this.#graceMs - ageMs));
  }

  schedule(sessionID: string, _inboxID: string, createdAt: number): void {
    if (this.#stopped) return;
    if (
      this.ports.isRunning(sessionID) ||
      this.ports.isShellBusy(sessionID) ||
      this.ports.hasPendingAttention(sessionID)
    ) return;
    const ageMs = createdAt > 0 ? Math.max(0, this.#now() - createdAt) : 0;
    this.#arm(sessionID, Math.max(0, this.#graceMs - ageMs));
  }

  inspect(sessionID: string, delayMs = 0): void {
    if (this.#stopped) return;
    if (
      this.ports.isRunning(sessionID) ||
      this.ports.isShellBusy(sessionID) ||
      this.ports.hasPendingAttention(sessionID)
    ) return;
    this.#arm(sessionID, Math.max(0, delayMs));
  }

  cancel(sessionID: string): void {
    const existing = this.#timers.get(sessionID);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.#timers.delete(sessionID);
  }

  settled(sessionID: string, inboxID: string): void {
    this.#attempts.delete(`${sessionID}:${inboxID}`);
  }

  retire(sessionID: string): void {
    this.cancel(sessionID);
    const prefix = `${sessionID}:`;
    for (const key of this.#attempts.keys()) {
      if (key.startsWith(prefix)) this.#attempts.delete(key);
    }
  }

  reset(): void {
    this.#clearTimers();
    this.#generation.abort(
      new DOMException("V2 connection reset", "AbortError"),
    );
    this.#generation = new AbortController();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearTimers();
    this.#generation.abort(
      new DOMException("V2 inbox recovery stopped", "AbortError"),
    );
    await Promise.allSettled([...this.#inFlight]);
    this.#attempts.clear();
    this.#activeChecks.clear();
  }

  #clearTimers(): void {
    for (const { timer } of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #arm(sessionID: string, delayMs: number): void {
    if (this.#stopped) return;
    const delay = Math.max(0, Math.ceil(delayMs));
    const dueAt = this.#now() + delay;
    const existing = this.#timers.get(sessionID);
    if (existing && existing.dueAt <= dueAt) return;
    if (existing) clearTimeout(existing.timer);
    const entry = {
      dueAt,
      timer: setTimeout(() => {
        if (this.#timers.get(sessionID) === entry) {
          this.#timers.delete(sessionID);
        }
        this.#startCheck(sessionID);
      }, delay),
    };
    this.#timers.set(sessionID, entry);
  }

  #setAttempt(key: string, record: AttemptRecord): void {
    this.#attempts.delete(key);
    if (this.#attempts.size >= MAX_ATTEMPT_RECORDS) {
      const oldest = this.#attempts.keys().next().value;
      if (oldest !== undefined) this.#attempts.delete(oldest);
    }
    this.#attempts.set(key, record);
  }

  #startCheck(sessionID: string): void {
    if (
      this.#stopped ||
      this.#activeChecks.has(sessionID) ||
      this.ports.isRunning(sessionID) ||
      this.ports.isShellBusy(sessionID) ||
      this.ports.hasPendingAttention(sessionID)
    ) return;
    this.#activeChecks.add(sessionID);
    const task = this.#runCheck(sessionID).finally(() => {
      this.#activeChecks.delete(sessionID);
      this.#inFlight.delete(task);
    });
    this.#inFlight.add(task);
  }

  async #runCheck(sessionID: string): Promise<void> {
    if (this.#stopped) return;
    let client: V2Client;
    try {
      client = this.ports.client();
    } catch {
      return;
    }
    const signal = this.#generation.signal;
    if (
      signal.aborted || client.signal.aborted || this.#unsupported.has(client)
    ) return;
    const combined = AbortSignal.any([signal, client.signal]);
    try {
      const active = await client.read(
        (api) => api.session.active({ signal: combined }),
        combined,
        "background",
      );
      if (
        combined.aborted ||
        this.#stopped ||
        active[sessionID] ||
        this.ports.isRunning(sessionID) ||
        this.ports.isShellBusy(sessionID) ||
        this.ports.hasPendingAttention(sessionID)
      ) return;
      const raw = await client.read(
        (api) => api.session.get({ sessionID }, { signal: combined }),
        combined,
        "background",
      );
      if (
        combined.aborted ||
        this.#stopped ||
        raw.revert ||
        raw.outcome !== "succeeded"
      ) return;
      let items: readonly NativeInboxItem[];
      try {
        items = await client.read(
          (api) => api.session.inbox.list({ sessionID }, { signal: combined }),
          combined,
          "background",
        );
      } catch (error) {
        if (isUnsupportedInboxFailure(error)) {
          this.#unsupported.add(client);
          return;
        }
        throw error;
      }
      if (
        combined.aborted ||
        this.#stopped ||
        this.ports.isRunning(sessionID) ||
        this.ports.isShellBusy(sessionID) ||
        this.ports.hasPendingAttention(sessionID)
      ) return;
      const decision = selectWakeCandidate({
        active: false,
        shellBusy: false,
        hasPendingAttention: false,
        hasRevert: Boolean(raw.revert),
        outcome: raw.outcome,
        items,
        now: this.#now(),
        graceMs: this.#graceMs,
      });
      if (decision.kind === "ineligible") return;
      if (decision.kind === "wait") {
        this.#arm(sessionID, decision.remainingMs);
        return;
      }
      const key = `${sessionID}:${decision.item.id}`;
      const record = this.#attempts.get(key) ?? { count: 0, lastAt: 0 };
      if (record.count >= this.#maxAttempts) {
        if (!record.exhaustedReported) {
          this.#setAttempt(key, { ...record, exhaustedReported: true });
          this.ports.diagnostic(
            new Error(
              `V2 inbox item ${decision.item.id} in session ${sessionID} remained stranded after ${this.#maxAttempts} wake attempts`,
            ),
          );
        }
        return;
      }
      if (record.count > 0) {
        const elapsed = this.#now() - record.lastAt;
        if (elapsed < this.#retryBackoffMs) {
          this.#arm(sessionID, Math.max(1, this.#retryBackoffMs - elapsed));
          return;
        }
      }
      const nextCount = record.count + 1;
      this.#setAttempt(key, { count: nextCount, lastAt: this.#now() });
      const outcome = await wakeInboxItem(client, sessionID, decision.item, {
        signal: combined,
      });
      if (outcome === "unsupported") {
        this.#unsupported.add(client);
        return;
      }
      if (
        outcome === "woken" &&
        !combined.aborted &&
        !this.#stopped
      ) {
        this.#arm(sessionID, this.#retryBackoffMs);
      }
    } catch (error) {
      if (
        this.#stopped ||
        signal.aborted ||
        client.signal.aborted ||
        isAbortError(error) ||
        isMissingSessionError(error) ||
        (error instanceof OperationFailure && error.outcome === "unavailable")
      ) return;
      this.ports.diagnostic(error);
    }
  }
}
