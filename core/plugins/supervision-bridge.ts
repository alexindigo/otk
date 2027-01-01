// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState, IndexMetadata } from "@otk/protocol";
import type { PluginControl, PluginPolicyStore, PluginStore } from "@otk/store";
import type { InboxFeature, SessionEntityRemoval } from "../features/inbox.ts";
import type { IndexStore } from "../index/store.ts";
import type { PluginAuthority } from "./host.ts";
import type { PluginHook, PluginSource } from "./manifest.ts";
import {
  hasNoPendingActivity,
  liveRunEnded,
  type OccurrenceFence,
  type PendingPluginEffect,
  type PromptResolution,
  type RunOccurrence,
  settledOccurrence,
  supersededLiveRunEnded,
} from "./supervision-events.ts";

const HISTORY_LIMIT = 16;
const REMOVED_SESSIONS = "otk-host:removed-plugin-sessions";
interface Watch {
  value?: EntityState;
  emittedRunEnded: Set<number>;
  recentOccurrences: RunOccurrence[];
  retiredTerminals: Set<number>;
  /** A pruned terminal cannot become a new occurrence on replay. */
  through: number;
  epoch: number;
}
interface Lane {
  source: PluginSource;
  pluginId: string;
  sessionID: string;
  dirty: boolean;
  reconcile: boolean;
  controls: Map<string, PluginControl>;
  resolved: Map<string, PromptResolution>;
  through: number;
  settled: Map<string, string>;
  tokens: Map<string, string>;
  running?: Promise<void>;
}
interface Token {
  fence: OccurrenceFence;
  epoch: number;
  authority: PluginAuthority;
}
export interface SupervisionBridgeOptions {
  policy: PluginPolicyStore;
  storage: PluginStore;
  inbox: Pick<InboxFeature, "observeEntities">;
  index: Pick<IndexStore, "getMetadata" | "observe">;
  /** Called only by the per-plugin/session serialized dispatcher. */
  dispatch(
    authority: PluginAuthority,
    hook: PluginHook,
    payload: unknown,
    sessionID: string,
  ): Promise<void>;
  now?(): number;
  /** The composed host resolves approved overrides and live runtime policy. */
  policyRevision?(source: PluginSource, pluginId: string): number | undefined;
  /** The ledger integration supplies durable effect reconciliation facts. */
  pendingEffect?(
    source: PluginSource,
    pluginId: string,
    sessionID: string,
  ): PendingPluginEffect | undefined;
  diagnostic?(error: unknown): void;
}
export type OccurrenceInvalidation =
  | "work"
  | "input"
  | "prompt"
  | "abort"
  | "control"
  | "archive"
  | "delete"
  | "owner"
  | "terminal"
  | "eviction";

function pluginKey(source: PluginSource, pluginId: string): string {
  return `${source}:${pluginId}`;
}
function laneKey(
  source: PluginSource,
  pluginId: string,
  sessionID: string,
): string {
  return `${pluginKey(source, pluginId)}:${sessionID}`;
}
function remember(values: Set<number>, terminal: number): void {
  values.add(terminal);
  if (values.size > HISTORY_LIMIT) values.delete(values.values().next().value!);
}
function root(entry: IndexMetadata | undefined): boolean {
  // Unknown IDs must be retained for keyed hydration, not treated as gone.
  return !entry?.parentID && !entry?.deleted && !entry?.archived;
}

/** Entity evidence owns eligibility; Workers only consume ordered occurrences.
 * Retention and deletion cleanup do not depend on Worker availability. */
export class SupervisionBridge {
  readonly #watches = new Map<string, Watch>();
  readonly #lanes = new Map<string, Lane>();
  readonly #owners = new Map<string, PluginAuthority>();
  readonly #tokens = new Map<string, Token>();
  readonly #work = new Set<Promise<void>>();
  readonly #stops: (() => void)[];
  #closed = false;
  constructor(readonly options: SupervisionBridgeOptions) {
    this.refreshControls();
    this.#stops = [
      options.inbox.observeEntities((upserts, removals) =>
        this.#observe(upserts, removals)
      ),
      options.index.observe((entry, before) =>
        options.policy.db.afterCurrentWrite(() => this.#metadata(entry, before))
      ),
    ];
  }
  retained(): readonly string[] {
    return [...this.#watches.keys()].filter((id) =>
      root(this.options.index.getMetadata(id))
    );
  }
  recentOccurrences(sessionID: string): readonly RunOccurrence[] {
    return this.#watches.get(sessionID)?.recentOccurrences.map((item) => ({
      ...item,
    })) ?? [];
  }
  #now(): number {
    return this.options.now?.() ?? Date.now();
  }
  #controls(sessionID: string, lane?: Lane): PluginControl[] {
    return this.options.policy.controls(sessionID).filter((control) =>
      control.enabled && (!lane || control.source === lane.source &&
          control.pluginId === lane.pluginId)
    );
  }
  /** Synchronous startup/control retention. Call after committed policy edits. */
  refreshControls(): void {
    if (this.#closed) return;
    const enabled = this.options.policy.enabledSessions();
    const ids = new Set(enabled.map((control) => control.sessionID));
    for (const id of this.#watches.keys()) {
      if (ids.has(id)) continue;
      this.invalidate(id, "control");
      this.#watches.delete(id);
      for (const [key, lane] of this.#lanes) {
        if (
          lane.sessionID === id && !lane.running && !lane.controls.size &&
          !lane.resolved.size
        ) this.#lanes.delete(key);
      }
    }
    for (const id of ids) {
      if (this.#watches.has(id)) continue;
      this.#watches.set(id, {
        emittedRunEnded: new Set(),
        recentOccurrences: [],
        retiredTerminals: new Set(),
        through: 0,
        epoch: 0,
      });
    }
    for (const control of enabled) this.#lane(control);
  }
  #lane(control: PluginControl): Lane {
    const key = laneKey(control.source, control.pluginId, control.sessionID);
    let lane = this.#lanes.get(key);
    if (!lane) {
      lane = {
        ...control,
        dirty: false,
        reconcile: true,
        controls: new Map(),
        resolved: new Map(),
        through: control.baselineTerminal,
        settled: new Map(),
        tokens: new Map(),
      };
      this.#lanes.set(key, lane);
    } else {
      lane.through = Math.max(lane.through, control.baselineTerminal);
    }
    return lane;
  }
  /** Host activation/recovery port. Tokens are minted against this live owner
   * only when a queued settled occurrence actually reaches dispatch. */
  reconcile(authority: PluginAuthority): void {
    if (this.#closed || !authority.current()) return;
    const key = pluginKey(authority.source, authority.pluginId);
    const previous = this.#owners.get(key);
    if (previous !== authority) {
      for (const lane of this.#lanes.values()) {
        if (
          lane.source !== authority.source ||
          lane.pluginId !== authority.pluginId
        ) continue;
        this.#revoke(lane);
        lane.settled.clear();
      }
    }
    this.#owners.set(key, authority);
    if (previous !== authority) {
      authority.signal.addEventListener("abort", () => {
        for (const lane of this.#lanes.values()) {
          if (
            lane.source === authority.source &&
            lane.pluginId === authority.pluginId &&
            this.#owners.get(key) === authority
          ) {
            this.#revoke(lane);
          }
        }
      }, { once: true });
    }
    for (const lane of this.#lanes.values()) {
      if (
        lane.source !== authority.source || lane.pluginId !== authority.pluginId
      ) continue;
      lane.reconcile = true;
      this.#schedule(lane);
    }
  }
  controlChanged(control: PluginControl): void {
    this.invalidate(control.sessionID, "control");
    // Queue the Off notification even though it no longer retains the session.
    const lane = this.#lane(control);
    lane.controls.set(control.controlId, control);
    lane.settled.delete(control.controlId);
    this.refreshControls();
    this.#lanes.set(laneKey(lane.source, lane.pluginId, lane.sessionID), lane);
    this.#schedule(lane);
  }
  promptResolved(
    source: PluginSource,
    pluginId: string,
    event: PromptResolution,
  ): void {
    const lane = this.#lanes.get(laneKey(source, pluginId, event.sessionID));
    if (!lane) return;
    lane.resolved.set(event.occurrenceKey, { ...event });
    if (lane.resolved.size > HISTORY_LIMIT) {
      lane.resolved.delete(lane.resolved.keys().next().value!);
      lane.reconcile = true;
    }
    this.#schedule(lane);
  }
  /** Call synchronously at user admission/Stop, before any async native action. */
  invalidate(sessionID: string, reason: OccurrenceInvalidation): void {
    const watch = this.#watches.get(sessionID);
    if (watch) {
      watch.epoch++;
      const terminal = watch.value?.terminal;
      if (
        terminal && (reason !== "work" || watch.emittedRunEnded.has(terminal))
      ) {
        remember(watch.retiredTerminals, terminal);
      }
    }
    for (const lane of this.#lanes.values()) {
      if (lane.sessionID === sessionID) this.#revoke(lane);
    }
  }
  #revoke(lane: Lane): void {
    for (const token of lane.tokens.values()) this.#tokens.delete(token);
    lane.tokens.clear();
  }
  #metadata(entry: IndexMetadata, before?: IndexMetadata): void {
    if (entry.deleted) {
      this.#remove(entry.id);
      return;
    }
    if (entry.archived || entry.parentID) {
      this.invalidate(entry.id, "archive");
    } else if (
      before &&
      (entry.owner !== before.owner || entry.ownerKind !== before.ownerKind)
    ) {
      this.invalidate(entry.id, "owner");
    }
  }
  #observe(
    upserts: readonly EntityState[],
    removals: readonly SessionEntityRemoval[],
  ): void {
    if (this.#closed) return;
    for (const removal of removals) {
      if (removal.permanent) this.#remove(removal.id);
      else {
        this.invalidate(removal.id, "eviction");
        const watch = this.#watches.get(removal.id);
        if (watch) watch.value = undefined;
      }
    }
    for (const value of upserts) {
      if (value.kind !== "session") continue;
      const watch = this.#watches.get(value.id);
      if (!watch) continue;
      const before = watch.value;
      if (before?.terminal !== value.terminal) {
        this.invalidate(value.id, "terminal");
      }
      watch.value = value;
      if (value.evidence?.work) this.invalidate(value.id, "work");
      else if (!hasNoPendingActivity(value)) this.invalidate(value.id, "input");
      if (!root(this.options.index.getMetadata(value.id))) {
        this.invalidate(value.id, "archive");
        continue;
      }
      if (
        (liveRunEnded(value) || supersededLiveRunEnded(value)) &&
        value.terminal > watch.through
      ) {
        watch.through = value.terminal;
        remember(watch.emittedRunEnded, value.terminal);
        watch.recentOccurrences.push({
          terminal: value.terminal,
          ...(value.runID ? { runID: value.runID } : {}),
          outcome: value.outcome,
          at: this.#now(),
        });
        if (watch.recentOccurrences.length > HISTORY_LIMIT) {
          watch.recentOccurrences.shift();
        }
        if (value.outcome !== "succeeded" || !hasNoPendingActivity(value)) {
          remember(watch.retiredTerminals, value.terminal);
        }
      }
      for (const control of this.#controls(value.id)) {
        this.#schedule(this.#lane(control));
      }
    }
  }
  #remove(sessionID: string): void {
    this.invalidate(sessionID, "delete");
    this.options.policy.db.write((tx) => {
      this.options.policy.deleteSession(sessionID, tx);
      this.options.storage.deleteSessionInTx(sessionID, tx);
      this.options.storage.setInTx(REMOVED_SESSIONS, sessionID, "1", tx);
    });
    this.#watches.delete(sessionID);
    for (const [key, lane] of this.#lanes) {
      if (lane.sessionID === sessionID) this.#lanes.delete(key);
    }
  }
  /** One host-owned marker per permanent deletion, with no resident ID history.
   * Checked within the same synchronous write as any Worker session-data edit. */
  removed(sessionID: string): boolean {
    return !!this.options.index.getMetadata(sessionID)?.deleted ||
      this.options.storage.scope(REMOVED_SESSIONS).get(sessionID) !== undefined;
  }
  #policy(source: PluginSource, pluginId: string): number | undefined {
    if (this.options.policyRevision) {
      return this.options.policyRevision(source, pluginId);
    }
    const row = this.options.policy.policy(source, pluginId);
    if (!(row?.enabled ?? source === "builtin")) return;
    if (
      source === "builtin" &&
      this.options.policy.policy("user", pluginId)?.enabled
    ) return;
    return row?.revision ?? 0;
  }
  #eligible(watch: Watch): boolean {
    const value = watch.value;
    const entry = value && this.options.index.getMetadata(value.id);
    return !!value && !!entry && root(entry) &&
      watch.emittedRunEnded.has(value.terminal ?? 0) &&
      !watch.retiredTerminals.has(value.terminal ?? 0) &&
      settledOccurrence(value);
  }
  occurrence(
    token: string,
    authority: PluginAuthority,
  ): OccurrenceFence | undefined {
    const current = this.#tokens.get(token);
    if (
      current?.authority !== authority ||
      !this.validateOccurrence(token, current.fence)
    ) return;
    return { ...current.fence };
  }
  validateOccurrence(token: string, expected: OccurrenceFence): boolean {
    const current = this.#tokens.get(token);
    if (!current || !current.authority.current()) return false;
    const fence = current.fence;
    if (
      fence.source !== expected.source ||
      fence.pluginId !== expected.pluginId ||
      fence.controlId !== expected.controlId ||
      fence.controlRevision !== expected.controlRevision ||
      fence.policyRevision !== expected.policyRevision ||
      fence.sessionID !== expected.sessionID ||
      fence.terminal !== expected.terminal ||
      fence.ownerGeneration !== expected.ownerGeneration
    ) return false;
    const watch = this.#watches.get(fence.sessionID);
    const control = this.#controls(fence.sessionID).find((row) =>
      row.source === fence.source && row.pluginId === fence.pluginId &&
      row.controlId === fence.controlId
    );
    return !!watch && watch.epoch === current.epoch &&
      watch.value?.terminal === fence.terminal && this.#eligible(watch) &&
      control?.revision === fence.controlRevision &&
      this.#policy(fence.source, fence.pluginId) === fence.policyRevision &&
      this.#owners.get(pluginKey(fence.source, fence.pluginId)) ===
        current.authority;
  }
  #schedule(lane: Lane): void {
    lane.dirty = true;
    if (lane.running || this.#closed) return;
    const authority = this.#owners.get(pluginKey(lane.source, lane.pluginId));
    if (!authority?.current()) return;
    const work = Promise.resolve().then(() => this.#drain(lane, authority));
    lane.running = work;
    this.#work.add(work);
    work.catch((error) => this.options.diagnostic?.(error)).finally(() => {
      this.#work.delete(work);
      lane.running = undefined;
      const owner = this.#owners.get(pluginKey(lane.source, lane.pluginId));
      if (lane.dirty && owner?.current()) {
        this.#schedule(lane);
      }
      if (
        !this.#watches.has(lane.sessionID) && !lane.controls.size &&
        !lane.resolved.size
      ) {
        const key = laneKey(lane.source, lane.pluginId, lane.sessionID);
        if (this.#lanes.get(key) === lane) this.#lanes.delete(key);
      }
    });
  }
  #active(authority: PluginAuthority): boolean {
    return !this.#closed && authority.current() &&
      this.#owners.get(pluginKey(authority.source, authority.pluginId)) ===
        authority;
  }
  async #send(
    lane: Lane,
    authority: PluginAuthority,
    hook: PluginHook,
    payload: unknown,
  ): Promise<void> {
    if (!this.#active(authority)) {
      throw new Error("Plugin supervision owner retired");
    }
    await this.options.dispatch(authority, hook, payload, lane.sessionID);
    if (!this.#active(authority)) {
      throw new Error("Plugin supervision owner retired");
    }
  }
  async #drain(lane: Lane, authority: PluginAuthority): Promise<void> {
    while (lane.dirty && this.#active(authority)) {
      lane.dirty = false;
      for (const [id, control] of lane.controls) {
        await this.#send(lane, authority, "control.changed", {
          controlID: control.controlId,
          sessionID: lane.sessionID,
          on: control.enabled,
          controlRevision: control.revision,
          baselineTerminal: control.baselineTerminal,
          at: this.#now(),
        });
        if (lane.controls.get(id) === control) lane.controls.delete(id);
      }
      for (const [key, event] of lane.resolved) {
        await this.#send(lane, authority, "prompt.resolved", event);
        if (lane.resolved.get(key) === event) lane.resolved.delete(key);
      }
      const watch = this.#watches.get(lane.sessionID);
      const controls = this.#controls(lane.sessionID, lane);
      if (
        !watch || !controls.length ||
        this.#policy(lane.source, lane.pluginId) === undefined
      ) continue;
      if (lane.reconcile) {
        const effect = this.options.pendingEffect?.(
          lane.source,
          lane.pluginId,
          lane.sessionID,
        );
        await this.#send(lane, authority, "session.reconcile", {
          sessionID: lane.sessionID,
          controlOn: true,
          controlRevision: controls[0].revision,
          baselineTerminal: controls[0].baselineTerminal,
          recentOccurrences: this.recentOccurrences(lane.sessionID),
          ...(effect ? { pendingEffect: effect } : {}),
          at: this.#now(),
        });
        lane.reconcile = false;
      }
      if (this.#watches.get(lane.sessionID) !== watch) continue;
      for (const occurrence of watch.recentOccurrences.slice()) {
        if (occurrence.terminal <= lane.through) continue;
        await this.#send(lane, authority, "session.runEnded", {
          sessionID: lane.sessionID,
          ...occurrence,
        });
        lane.through = occurrence.terminal;
      }
      for (const control of this.#controls(lane.sessionID, lane)) {
        if (!this.#eligible(watch)) continue;
        const value = watch.value!;
        // A terminal can arrive while a runEnded callback is in flight. Its
        // ordered runEnded must reach this Worker before its settled callback.
        if (
          value.terminal! > lane.through || lane.controls.size ||
          lane.resolved.size
        ) continue;
        if (value.terminal! <= control.baselineTerminal) continue;
        const policyRevision = this.#policy(lane.source, lane.pluginId);
        if (policyRevision === undefined) continue;
        const key =
          `${value.terminal}:${control.revision}:${policyRevision}:${authority.generation}`;
        if (lane.settled.get(control.controlId) === key) continue;
        const fence: OccurrenceFence = {
          source: lane.source,
          pluginId: lane.pluginId,
          controlId: control.controlId,
          controlRevision: control.revision,
          policyRevision,
          sessionID: lane.sessionID,
          terminal: value.terminal!,
          ownerGeneration: authority.generation,
        };
        const token = crypto.randomUUID();
        const previous = lane.tokens.get(control.controlId);
        if (previous) this.#tokens.delete(previous);
        this.#tokens.set(token, { fence, epoch: watch.epoch, authority });
        lane.tokens.set(control.controlId, token);
        await this.#send(lane, authority, "session.settled", {
          sessionID: lane.sessionID,
          terminal: value.terminal,
          runID: value.runID,
          outcome: "succeeded",
          at: this.#now(),
          occurrenceToken: token,
          controlID: control.controlId,
          controlOn: true,
          controlRevision: control.revision,
          baselineTerminal: control.baselineTerminal,
        });
        lane.settled.set(control.controlId, key);
      }
    }
  }
  /** Join current callbacks, including lanes removed during native deletion. */
  async idle(): Promise<void> {
    while (this.#work.size) await Promise.allSettled([...this.#work]);
  }
  /** Awaited teardown leaves no dispatch using a store after its owner closes. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const stop of this.#stops) stop();
    this.#tokens.clear();
    await this.idle();
    this.#lanes.clear();
    this.#owners.clear();
    this.#watches.clear();
  }
}
