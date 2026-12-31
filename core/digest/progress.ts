// SPDX-License-Identifier: LGPL-3.0-only
import type { ProgressFacts } from "@otk/protocol";

export function catalogRowProgress(
  row:
    | {
      state: string;
      deleted_at: number | null;
      message_count?: number | null;
    }
    | undefined,
  pending: boolean,
): { ready: boolean; messages: number } | undefined {
  if (!row || row.deleted_at !== null) return undefined;
  return {
    ready: row.state === "ready" || !pending,
    messages: row.message_count ?? 0,
  };
}

/** Incremental counts from the worker's existing bounded enumeration. No SQL. */
export class DigestProgress {
  #rows = new Map<
    string,
    { directory: string; ready: boolean; messages: number }
  >();
  #scopes = new Map<string | undefined, ProgressFacts>();
  #complete = false;
  // Initial readiness is monotone; the live queue can requeue ready rows.
  #initialPending = new Map<string, string>();
  #settled = new Set<string | undefined>();
  constructor(readonly generation: string, readonly now = Date.now) {
    this.#scope(undefined);
  }
  #scope(directory: string | undefined): ProgressFacts {
    let value = this.#scopes.get(directory);
    if (!value) {
      const now = this.now();
      value = {
        generation: this.generation,
        directory,
        phase: "enumerating",
        eligible: null,
        completed: 0,
        queued: 0,
        chunks: 0,
        messages: 0,
        activeMs: 0,
        started: now,
        advanced: now,
      };
      this.#scopes.set(directory, value);
      if (this.#settled.has(undefined)) this.#settled.add(directory);
    }
    return value;
  }
  row(id: string, directory: string, ready: boolean, messages = 0): void {
    const previous = this.#rows.get(id);
    if (
      previous?.directory === directory && previous.ready === ready &&
      previous.messages === messages
    ) return;
    if (previous) this.#contribute(previous, -1);
    if (ready) this.#initialPending.delete(id);
    else if (
      !previous && !this.#complete || this.#initialPending.has(id)
    ) this.#initialPending.set(id, directory);
    const next = { directory, ready, messages };
    this.#rows.set(id, next);
    this.#contribute(next, 1);
    this.#settle();
  }
  update(
    id: string,
    ready: boolean,
    messages: number,
    directory = this.#rows.get(id)?.directory,
  ): void {
    if (directory !== undefined) this.row(id, directory, ready, messages);
  }
  remove(id: string): void {
    const row = this.#rows.get(id);
    if (row) {
      this.#rows.delete(id);
      this.#initialPending.delete(id);
      this.#contribute(row, -1);
      this.#settle();
    }
  }
  #contribute(
    row: { directory: string; ready: boolean; messages: number },
    sign: number,
  ): void {
    for (const key of [undefined, row.directory]) {
      const scope = this.#scope(key);
      scope.eligible = (scope.eligible ?? 0) + sign;
      scope.completed += sign * Number(row.ready);
      scope.messages += sign * row.messages;
      scope.queued = scope.eligible - scope.completed;
      scope.advanced = this.now();
    }
  }
  complete(): void {
    this.#complete = true;
    this.#settle();
  }
  #settle(): void {
    if (!this.#complete) return;
    const pending = new Set(this.#initialPending.values());
    for (const key of this.#scopes.keys()) {
      if (key === undefined ? !pending.size : !pending.has(key)) {
        this.#settled.add(key);
      }
    }
  }
  enumerate(): void {
    // Refresh scans are not a new initial-discovery lifetime. Only a new
    // DigestProgress owner/generation starts with an unknown total.
    if (!this.#complete) this.#scope(undefined);
  }
  chunk(directory: string | undefined, activeMs: number): void {
    for (
      const key of directory === undefined
        ? [undefined]
        : [undefined, directory]
    ) {
      const value = this.#scope(key);
      value.chunks++;
      value.activeMs += Math.max(0, activeMs);
      value.advanced = this.now();
    }
  }
  values(wait?: string): ProgressFacts[] {
    return [...this.#scopes.values()].map((scope) => {
      const discovery = this.#settled.has(scope.directory)
        ? "complete"
        : this.#complete
        ? "summaries"
        : "enumerating";
      return {
        ...scope,
        discovery,
        eligible: this.#complete ? scope.eligible ?? 0 : null,
        phase: !this.#complete && !scope.queued
          ? "enumerating"
          : scope.queued
          ? "summaries"
          : "ready",
        wait: scope.queued || !this.#complete ? wait : undefined,
      };
    });
  }
}
