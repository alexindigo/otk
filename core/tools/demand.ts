// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessToolHost } from "@otk/harness";
import type { IndexStore } from "../index/store.ts";
import type { RpcRegistry } from "../ws/registry.ts";

export interface ToolHostLocation {
  instanceID: string;
  directory: string;
  toolHost?: HarnessToolHost;
}
export interface ToolDemandClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}
export interface ManagedToolScope<TState> {
  location: ToolHostLocation;
  state: TState;
  timer?: number;
}
export interface HarnessToolDemandOptions<TState> {
  location(sessionID: string): ToolHostLocation | undefined;
  create(location: ToolHostLocation): TState;
  reconcile(
    scope: ManagedToolScope<TState>,
    isCurrent: () => boolean,
  ): Promise<void>;
  retire(scope: ManagedToolScope<TState>): void;
  idleMs?: number;
  clock?: ToolDemandClock;
  diagnostic?(error: unknown): void;
}
const clock: ToolDemandClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => Number(setTimeout(fn, ms)),
  clearTimeout: (id) => clearTimeout(id),
};
export function toolScopeKey(location: ToolHostLocation): string {
  return JSON.stringify([location.instanceID, location.directory]);
}
export function resolveSessionToolLocation(
  index: IndexStore,
  rpc: RpcRegistry,
  sessionID: string,
): ToolHostLocation | undefined {
  const entry = index.getMetadata(sessionID);
  if (!entry || entry.deleted || entry.archived || !entry.directory) return;
  try {
    const target = rpc.context.sessionTarget(sessionID);
    if (target.available === false) return;
    return {
      instanceID: index.projectInstance(sessionID),
      directory: entry.directory,
      toolHost: target.harness.core.toolHost,
    };
  } catch {
    return;
  }
}
export function assertToolSessionInScope(
  resolveLocation: (id: string) => ToolHostLocation | undefined,
  scopeLocation: ToolHostLocation,
  sessionID: string,
): void {
  const location = resolveLocation(sessionID);
  if (!location || toolScopeKey(location) !== toolScopeKey(scopeLocation)) {
    throw new Error("Tool session does not belong to this directory");
  }
}
/** The single directory demand/lifetime owner, independent of hosted tools. */
export class HarnessToolDemand<TState> {
  readonly #clock: ToolDemandClock;
  readonly #demand = new Map<string, { count: number; active: boolean }>();
  readonly #scopes = new Map<string, ManagedToolScope<TState>>();
  #work: Promise<void> = Promise.resolve();
  #closed = false;
  constructor(readonly options: HarnessToolDemandOptions<TState>) {
    this.#clock = options.clock ?? clock;
  }
  subscriptions(id: string, count: number): void {
    if (this.#closed) return;
    const demand = this.#demand.get(id) ?? { count: 0, active: false };
    demand.count = count;
    this.#demand.set(id, demand);
    if (count > 0) this.activity(id);
    this.#prune(id);
  }
  observe(id: string, active: boolean): void {
    if (this.#closed) return;
    const demand = this.#demand.get(id) ?? { count: 0, active: false };
    demand.active = active;
    this.#demand.set(id, demand);
    if (active) this.activity(id);
    this.#prune(id);
  }
  #prune(id: string): void {
    const demand = this.#demand.get(id);
    if (!demand?.count && !demand?.active) this.#demand.delete(id);
    void this.refresh();
  }
  #scope(location: ToolHostLocation): ManagedToolScope<TState> {
    const key = toolScopeKey(location);
    const previous = this.#scopes.get(key);
    if (previous && previous.location.toolHost !== location.toolHost) {
      this.#retire(previous);
      this.#scopes.delete(key);
    }
    let scope = this.#scopes.get(key);
    if (!scope) {
      scope = { location, state: this.options.create(location) };
      this.#scopes.set(key, scope);
    }
    scope.location = location;
    return scope;
  }
  activity(id: string): void {
    if (this.#closed) return;
    const location = this.options.location(id);
    if (!location?.toolHost) return;
    const scope = this.#scope(location);
    if (scope.timer !== undefined) this.#clock.clearTimeout(scope.timer);
    scope.timer = undefined;
    void this.refresh();
  }
  connection(instanceID: string, state: "connected" | "unavailable"): void {
    if (this.#closed) return;
    if (state === "unavailable") {
      for (const [key, scope] of this.#scopes) {
        if (scope.location.instanceID !== instanceID) continue;
        this.#retire(scope);
        this.#scopes.delete(key);
      }
      return;
    }
    for (const id of this.#demand.keys()) this.activity(id);
  }
  refresh(): Promise<void> {
    this.#work = this.#work.then(() => this.#reconcile()).catch((error) =>
      this.options.diagnostic?.(error)
    );
    return this.#work;
  }
  #retire(scope: ManagedToolScope<TState>): void {
    if (scope.timer !== undefined) this.#clock.clearTimeout(scope.timer);
    this.options.retire(scope);
  }
  async #reconcile(): Promise<void> {
    if (this.#closed) return;
    const demanded = new Set<string>();
    for (const id of this.#demand.keys()) {
      const location = this.options.location(id);
      if (!location?.toolHost) continue;
      demanded.add(toolScopeKey(location));
      this.#scope(location);
    }
    for (const [key, scope] of [...this.#scopes]) {
      if (this.#closed || this.#scopes.get(key) !== scope) continue;
      if (demanded.has(key)) {
        if (scope.timer !== undefined) this.#clock.clearTimeout(scope.timer);
        scope.timer = undefined;
      } else if (scope.timer === undefined) {
        scope.timer = this.#clock.setTimeout(() => {
          if (this.#scopes.get(key) !== scope) return;
          this.#retire(scope);
          this.#scopes.delete(key);
        }, this.options.idleMs ?? 300_000);
      }
      const isCurrent = () => !this.#closed && this.#scopes.get(key) === scope;
      await this.options.reconcile(scope, isCurrent);
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    for (const scope of this.#scopes.values()) this.#retire(scope);
    this.#scopes.clear();
    this.#demand.clear();
    await this.#work;
  }
}
