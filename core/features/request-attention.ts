// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AttentionEntry,
  AttentionKind,
  IndexEntry,
  ServerFrame,
  SessionMetadata,
  ViewLease,
} from "@otk/protocol";
import type { SessionIndexView } from "@otk/harness";
import type { IndexStore } from "../index/store.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { SessionFormFact } from "./forms.ts";

export type { AttentionEntry, AttentionKind };

interface AttentionFacts {
  manualPermissionKeys?(id: string, keys: readonly string[]): readonly string[];
  approvalEnabled?(id: string): boolean;
  sessionForms?(id?: string): Iterable<SessionFormFact>;
  transcriptFinish?(id: string, after: number): number | undefined;
  finishedIDs?(): Iterable<string>;
}

interface DirectRequests {
  permissions: readonly string[];
  inputs: readonly string[];
  permissionsFresh: boolean;
  inputsFresh: boolean;
  /** Inventory and live keys are independent; only inventory proves absence. */
  freshPermissions?: readonly string[];
  livePermissions?: readonly string[];
  freshInputs?: readonly string[];
  evidence?: boolean;
}

interface ChildRequests {
  permissions: number;
  inputs: number;
  unknown: number;
}

interface ActivityAuthority {
  value: IndexEntry["activityAuthority"];
  reported: boolean;
}

/** Materializes reported request evidence on admitted rows, never legacy rows. */
class ReportedRequestAttention {
  #requests = new Map<string, { facts: DirectRequests; path: string[] }>();
  #child = new Map<string, ChildRequests>();
  #authority = new Map<string, ActivityAuthority>();
  constructor(
    private readonly index?: SessionIndexView,
    private readonly preserveStaleActivity = false,
  ) {}

  update(id: string, facts: DirectRequests): void {
    this.#replace(id, facts);
  }

  remove(id: string): void {
    this.#replace(id, undefined);
    this.#authority.delete(id);
  }

  recordAuthority(
    id: string,
    authority: IndexEntry["activityAuthority"],
  ): void {
    this.#authority.set(id, { value: authority, reported: true });
  }

  refresh(id: string, authority: IndexEntry["activityAuthority"]): void {
    this.recordAuthority(id, authority);
    this.reproject(id);
  }

  streamClosed(id: string): void {
    this.#authority.set(id, { value: "stale", reported: false });
  }

  /** Restore request evidence after a row write, without recording authority. */
  reproject(id: string): void {
    if (this.#requests.has(id) || this.#child.has(id)) this.#row(id, false);
  }

  /** Update staged request coverage and ancestor totals without emitting index writes. */
  stage(id: string, facts: DirectRequests | undefined): Set<string> {
    const index = this.index;
    if (!index) return new Set();
    const before = this.#requests.get(id);
    if (before) this.#apply(before.path, before.facts, -1);
    const path = facts && index.getMetadata(id) ? index.ancestors(id) : [];
    if (facts) {
      this.#requests.set(id, { facts, path });
      this.#apply(path, facts, 1);
    } else {
      this.#requests.delete(id);
    }
    return new Set([id, ...before?.path ?? [], ...path]);
  }

  /** Project staged request attention and authority onto an in-memory row
   * before writing to the index, avoiding intermediate upserts. */
  project(
    row: SessionMetadata,
    options?: { affected?: boolean },
  ): SessionMetadata {
    const index = this.index;
    if (!index || index.snapshotEntry(row.id)?.deleted) return row;
    if (
      !this.#requests.has(row.id) && !this.#child.has(row.id) &&
      !options?.affected
    ) return row;
    return this.#computeRow(row.id, row, false);
  }

  clear(): void {
    this.#requests.clear();
    this.#child.clear();
    this.#authority.clear();
  }

  #replace(id: string, facts: DirectRequests | undefined): void {
    for (const affected of this.stage(id, facts)) this.#row(affected);
  }

  #apply(path: string[], facts: DirectRequests, delta: number): void {
    for (const ancestor of path) {
      const totals = this.#child.get(ancestor) ??
        { permissions: 0, inputs: 0, unknown: 0 };
      totals.permissions += delta * facts.permissions.length;
      totals.inputs += delta * facts.inputs.length;
      if (!facts.permissionsFresh || !facts.inputsFresh) {
        totals.unknown += delta;
      }
      if (totals.permissions || totals.inputs || totals.unknown) {
        this.#child.set(ancestor, totals);
      } else this.#child.delete(ancestor);
    }
  }

  #computeRow(
    id: string,
    row: SessionMetadata,
    recordAuthority: boolean,
  ): SessionMetadata {
    const child = this.#child.get(id);
    const direct = this.#requests.get(id)?.facts;
    const unknown = child?.unknown ||
      direct && (!direct.permissionsFresh || !direct.inputsFresh);
    const saved = this.#authority.get(id);
    const authority = saved ??
      { value: row.activityAuthority, reported: false };
    if (!saved && recordAuthority) this.#authority.set(id, authority);
    // Only a native report establishes stale activity despite missing requests.
    const stale = authority.value === "stale" &&
      (authority.reported || this.preserveStaleActivity);
    const activityAuthority = unknown && !stale ? "unknown" : authority.value;
    const attention = {
      ...row.attention,
      permissions: direct?.permissions.length ?? 0,
      questions: direct?.inputs.length ?? 0,
      childPermissions: child?.permissions ?? 0,
      childQuestions: child?.inputs ?? 0,
    };
    const activity = direct && direct.evidence !== false
      ? {
        ...row.activity,
        permissions: {
          keys: [
            ...new Set([
              ...direct.freshPermissions ?? direct.permissions,
              ...direct.livePermissions ?? [],
            ]),
          ],
          fresh: direct.permissionsFresh || !!direct.livePermissions?.length,
        },
        inputs: {
          keys: direct.freshInputs ?? direct.inputs,
          fresh: direct.inputsFresh,
        },
      }
      : row.activity;
    if (
      activityAuthority !== row.activityAuthority ||
      JSON.stringify(attention) !== JSON.stringify(row.attention) ||
      JSON.stringify(activity) !== JSON.stringify(row.activity)
    ) {
      return { ...row, activityAuthority, activity, attention };
    }
    return row;
  }

  #row(id: string, recordAuthority = true): void {
    const index = this.index!;
    const row = index.getMetadata(id);
    if (!row || index.snapshotEntry(id)?.deleted) return;
    const next = this.#computeRow(id, row, recordAuthority);
    if (next !== row) index.upsertMetadata(next);
  }
}

/** Session attention kinds and the separate legacy cross-project route projection. */
export class RequestAttention implements FrameSource {
  static Reported = ReportedRequestAttention;
  #pending = new Set<string>();
  #routes = new Map<
    string,
    {
      permissions: number;
      questions: number;
      childPermissions: number;
      childQuestions: number;
    }
  >();
  #stops: (() => void)[];
  constructor(
    readonly index: IndexStore,
    // Ordinary asks keep native routing. Fallbacks borrow the public request
    // identities released by the shared grace.
    readonly permissionRoute: (id: string) => false | readonly { id: string }[],
    readonly facts: AttentionFacts = {},
  ) {
    const observe = (entry: IndexEntry) => {
      if (
        !entry.deleted &&
        (entry.attention.permissions || entry.attention.questions ||
          entry.activity?.permissions?.keys.length ||
          entry.activity?.inputs?.keys.length)
      ) this.#pending.add(entry.id);
      else this.#pending.delete(entry.id);
    };
    for (const entry of index.snapshotEntries()) observe(entry);
    this.#stops = [
      index.observe((entry, _before, delta) => {
        if (!delta) observe(entry);
      }),
      index.observeDeparture((id) => {
        this.#pending.delete(id);
      }),
    ];
  }
  pendingIDs(): Iterable<string> {
    return this.#pending.values();
  }
  sessionForms(id?: string): Iterable<SessionFormFact> {
    return this.facts.sessionForms?.(id) ?? [];
  }
  /** Group published rows once when summarizing multiple sessions. */
  attentionOf(
    id: string,
    watermark?: number,
    forms = this.sessionForms(id),
  ): AttentionKind[] {
    const entry = this.index.snapshotEntry(id);
    if (entry?.deleted) return [];

    // Aggregate authority can be unknown while particular requests are fresh
    // (e.g. a current live ask beside stale inventory from another location).
    const activity = entry?.activityAuthority === "stale"
      ? undefined
      : entry?.activity;
    const kinds: AttentionKind[] = [];
    if (activity?.permissions?.fresh === true) {
      const keys = activity.permissions.keys;
      const manual = this.facts.manualPermissionKeys?.(id, keys) ??
        (this.facts.approvalEnabled?.(id) ? [] : keys);
      if (manual.length) kinds.push("permission");
    }

    let question = false;
    const formIDs = new Set<string>();
    for (const row of forms) {
      if (row.sessionID !== id) continue;
      if (row.presentation === "question") question = true;
      else formIDs.add(row.id);
    }
    const inputs = activity?.inputs;
    if (inputs?.fresh === true && inputs.keys.length) {
      // A typed row's published ID is in the form namespace, even for a
      // compatibility question. Only a matching form replaces a generic key.
      const requestID = this.index.requestID;
      question ||= !formIDs.size ||
        inputs.keys.some((key) =>
          !formIDs.has(requestID?.(id, "form", key) ?? key)
        );
    }
    if (question) kinds.push("question");
    if (formIDs.size) kinds.push("form");
    if (
      watermark !== undefined &&
      this.facts.transcriptFinish?.(id, watermark) !== undefined
    ) kinds.push("finished");
    return kinds;
  }
  /** Summarize all sessions currently needing attention without a full catalog scan. */
  summary(watermark?: number): AttentionEntry[] {
    const formsBySession = new Map<string, SessionFormFact[]>();
    for (const row of this.sessionForms()) {
      const list = formsBySession.get(row.sessionID);
      if (list) list.push(row);
      else formsBySession.set(row.sessionID, [row]);
    }
    const candidates = new Set<string>([
      ...this.#pending,
      ...formsBySession.keys(),
      ...(watermark !== undefined ? this.facts.finishedIDs?.() ?? [] : []),
    ]);
    const entries: AttentionEntry[] = [];
    for (const sessionID of candidates) {
      const kinds = this.attentionOf(
        sessionID,
        watermark,
        formsBySession.get(sessionID) ?? [],
      );
      if (kinds.length) entries.push({ sessionID, kinds });
    }
    entries.sort((a, b) =>
      a.sessionID < b.sessionID ? -1 : a.sessionID > b.sessionID ? 1 : 0
    );
    return entries;
  }
  keys(): string[] {
    this.#routes.clear();
    const ensure = (id: string) => {
      let value = this.#routes.get(id);
      if (!value) {
        this.#routes.set(
          id,
          value = {
            permissions: 0,
            questions: 0,
            childPermissions: 0,
            childQuestions: 0,
          },
        );
      }
      return value;
    };
    for (const id of this.#pending) {
      const entry = this.index.getMetadata(id);
      if (!entry || entry.deleted) continue;
      const automatic = this.permissionRoute(id);
      const permissions = automatic === false
        ? entry.attention.permissions
        : automatic.length;
      const questions = entry.attention.questions;
      if (!permissions && !questions) continue;
      Object.assign(ensure(id), { permissions, questions });
      for (const parent of this.index.ancestors(id)) {
        const value = ensure(parent);
        value.childPermissions += permissions;
        value.childQuestions += questions;
      }
    }
    return [...this.#routes.keys()];
  }
  project(entry: IndexEntry, view: ViewLease): IndexEntry {
    const activity = entry.activity;
    const requestID = this.index.requestID;
    if (requestID && (activity?.permissions || activity?.inputs)) {
      const permissions = activity.permissions, inputs = activity.inputs;
      const permissionKeys = permissions?.keys.map((id) =>
        requestID(entry.id, "permission", id)
      );
      const inputKeys = inputs?.keys.map((id) =>
        requestID(entry.id, "question", id)
      );
      if (
        permissionKeys?.some((id, i) => id !== permissions?.keys[i]) ||
        inputKeys?.some((id, i) => id !== inputs?.keys[i])
      ) {
        entry = {
          ...entry,
          activity: {
            ...activity,
            ...(permissions && permissionKeys
              ? { permissions: { ...permissions, keys: permissionKeys } }
              : {}),
            ...(inputs && inputKeys
              ? { inputs: { ...inputs, keys: inputKeys } }
              : {}),
          },
        };
      }
    }
    const directory = view.directory ??
      (view.selected
        ? this.index.getMetadata(view.selected)?.directory
        : undefined);
    const attention = this.#routes.get(entry.id);
    const work = entry.activity?.work;
    const runningDescendant = !!view.selected && !!work?.fresh &&
      !!work.keys.length &&
      this.index.ancestors(entry.id).includes(view.selected);
    if (
      !attention || entry.directory === directory ||
      entry.id === view.selected || view.crumbs.includes(entry.id) ||
      view.rows.includes(entry.id) || runningDescendant
    ) return entry;
    const automatic = this.permissionRoute(entry.id);
    return {
      id: entry.id,
      parentID: entry.parentID,
      title: entry.title,
      directory: entry.directory,
      projectID: entry.projectID,
      hierarchy: entry.hierarchy,
      status: "idle",
      archived: false,
      timeCreated: 0,
      timeUpdated: 0,
      attention: { ...attention },
      // Pending identities are routing facts, not work/activity history. Every
      // presentation borrows their one request-owned arrival/settlement grace.
      activity: {
        permissions: automatic === false
          ? entry.activity?.permissions
          : { keys: automatic.map(({ id }) => id), fresh: true },
        inputs: entry.activity?.inputs,
      },
      digest: { state: "digesting", revision: 0, turns: {} },
    };
  }
  listen(_listener: (frame: ServerFrame) => void): () => void {
    return () => {};
  }
  close(): void {
    for (const stop of this.#stops) stop();
    this.#pending.clear();
    this.#routes.clear();
  }
}
