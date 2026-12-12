// SPDX-License-Identifier: LGPL-3.0-only
import type { IndexEntry, ServerFrame, ViewLease } from "@otk/protocol";
import type { SessionIndexView } from "@otk/harness";
import type { IndexStore } from "../index/store.ts";
import type { FrameSource } from "../ws/connections.ts";
import type { SessionFormFact } from "./forms.ts";

export type AttentionKind = "permission" | "question" | "form" | "finished";

interface AttentionFacts {
  manualPermissionKeys?(id: string, keys: readonly string[]): readonly string[];
  approvalEnabled?(id: string): boolean;
  sessionForms?(id?: string): Iterable<SessionFormFact>;
  transcriptFinish?(id: string, after: number): number | undefined;
}

interface DirectRequests {
  permissions: readonly string[];
  inputs: readonly string[];
  permissionsFresh: boolean;
  inputsFresh: boolean;
}

/** Materializes reported request evidence on admitted rows, never legacy rows. */
class ReportedRequestAttention {
  #requests = new Map<string, DirectRequests>();
  #touched = new Set<string>();
  #authority = new Map<string, IndexEntry["activityAuthority"]>();
  constructor(private readonly index?: SessionIndexView) {}

  update(id: string, facts: DirectRequests): void {
    this.#requests.set(id, facts);
    this.#publish();
  }

  remove(id: string): void {
    this.#requests.delete(id);
    this.#authority.delete(id);
    this.#publish();
  }

  refresh(): void {
    this.#publish();
  }

  clear(): void {
    this.#requests.clear();
    this.#touched.clear();
    this.#authority.clear();
  }

  #publish(): void {
    const index = this.index;
    if (!index) return;
    const child = new Map<
      string,
      { permissions: number; inputs: number; unknown: boolean }
    >();
    const touched = new Set(this.#touched);
    this.#touched = new Set();
    for (const [id, facts] of this.#requests) {
      if (!index.getMetadata(id)) continue;
      touched.add(id);
      this.#touched.add(id);
      const path = index.ancestors(id);
      for (const ancestor of path) {
        touched.add(ancestor);
        this.#touched.add(ancestor);
        const totals = child.get(ancestor) ??
          { permissions: 0, inputs: 0, unknown: false };
        totals.permissions += facts.permissions.length;
        totals.inputs += facts.inputs.length;
        totals.unknown ||= !facts.permissionsFresh || !facts.inputsFresh;
        child.set(ancestor, totals);
      }
    }
    for (const id of touched) this.#row(index, id, child.get(id));
  }

  #row(
    index: SessionIndexView,
    id: string,
    child?: { permissions: number; inputs: number; unknown: boolean },
  ): void {
    const row = index.getMetadata(id);
    if (!row || index.snapshotEntry(id)?.deleted) return;
    const direct = this.#requests.get(id);
    const unknown = child?.unknown ||
      direct && (!direct.permissionsFresh || !direct.inputsFresh);
    if (!this.#authority.has(id) || row.activityAuthority !== "unknown") {
      this.#authority.set(id, row.activityAuthority);
    }
    const activityAuthority = unknown ? "unknown" : this.#authority.get(id);
    const attention = {
      ...row.attention,
      permissions: direct?.permissions.length ?? 0,
      questions: direct?.inputs.length ?? 0,
      childPermissions: child?.permissions ?? 0,
      childQuestions: child?.inputs ?? 0,
    };
    const activity = direct
      ? {
        ...row.activity,
        permissions: {
          keys: direct.permissions,
          fresh: direct.permissionsFresh,
        },
        inputs: { keys: direct.inputs, fresh: direct.inputsFresh },
      }
      : row.activity;
    if (
      activityAuthority !== row.activityAuthority ||
      JSON.stringify(attention) !== JSON.stringify(row.attention) ||
      JSON.stringify(activity) !== JSON.stringify(row.activity)
    ) {
      index.upsertMetadata({ ...row, activityAuthority, activity, attention });
    }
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
        (entry.attention.permissions || entry.attention.questions)
      ) this.#pending.add(entry.id);
      else this.#pending.delete(entry.id);
    };
    for (const entry of index.snapshotEntries()) observe(entry);
    this.#stops = [
      index.observe((entry, _before, delta) => {
        if (!delta) observe(entry);
      }),
      index.observeRemoval((id) => {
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
