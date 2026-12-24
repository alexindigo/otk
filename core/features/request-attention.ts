// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AttentionEntry,
  AttentionKind,
  IndexEntry,
  ServerFrame,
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
  questions: readonly string[];
  forms: readonly string[];
  permissionsFresh: boolean;
  questionsFresh: boolean;
  formsFresh: boolean;
  /** Positive live presence or current inventory; stale items are excluded. */
  freshPermissions?: readonly string[];
  freshQuestions?: readonly string[];
  freshForms?: readonly string[];
  evidence?: boolean;
}

interface ChildRequests {
  permissions: number;
  inputs: number;
}

/** Materializes reported request evidence on admitted rows, never legacy rows. */
class ReportedRequestAttention {
  #requests = new Map<string, { facts: DirectRequests; path: string[] }>();
  #child = new Map<string, ChildRequests>();
  constructor(private readonly index?: SessionIndexView) {}

  update(id: string, facts: DirectRequests): void {
    this.#replace(id, facts);
  }

  remove(id: string): void {
    this.#replace(id, undefined);
  }

  /** Restore request evidence after a row write without touching activityAuthority. */
  reproject(id: string): void {
    if (this.#requests.has(id)) this.#row(id);
  }

  clear(): void {
    this.#requests.clear();
    this.#child.clear();
  }

  #replace(id: string, facts: DirectRequests | undefined): void {
    const index = this.index;
    if (!index) return;
    const before = this.#requests.get(id);
    if (before) this.#apply(before.path, before.facts, -1);
    const path = facts && index.getMetadata(id) ? index.ancestors(id) : [];
    if (facts) {
      this.#requests.set(id, { facts, path });
      this.#apply(path, facts, 1);
    } else {
      this.#requests.delete(id);
    }
    for (const affected of new Set([id, ...before?.path ?? [], ...path])) {
      this.#row(affected);
    }
  }

  #apply(path: string[], facts: DirectRequests, delta: number): void {
    for (const ancestor of path) {
      const totals = this.#child.get(ancestor) ??
        { permissions: 0, inputs: 0 };
      totals.permissions += delta * facts.permissions.length;
      totals.inputs += delta * (facts.questions.length + facts.forms.length);
      if (totals.permissions || totals.inputs) {
        this.#child.set(ancestor, totals);
      } else this.#child.delete(ancestor);
    }
  }

  #row(id: string): void {
    const index = this.index!;
    const child = this.#child.get(id);
    const row = index.getMetadata(id);
    if (!row || index.snapshotEntry(id)?.deleted) return;
    const direct = this.#requests.get(id)?.facts;
    const attention = {
      ...row.attention,
      permissions: direct?.permissions.length ?? 0,
      questions: direct ? direct.questions.length + direct.forms.length : 0,
      childPermissions: child?.permissions ?? 0,
      childQuestions: child?.inputs ?? 0,
    };
    const activity = direct && direct.evidence !== false
      ? (() => {
        const freshPermissions = direct.freshPermissions ?? direct.permissions;
        const freshQuestions = direct.freshQuestions ?? direct.questions;
        const freshForms = direct.freshForms ?? direct.forms;
        const inputsKeys = [...new Set([...freshQuestions, ...freshForms])];
        return {
          ...row.activity,
          permissions: {
            keys: [...freshPermissions],
            fresh: direct.permissionsFresh || freshPermissions.length > 0,
          },
          questions: {
            keys: [...freshQuestions],
            fresh: direct.questionsFresh || freshQuestions.length > 0,
          },
          forms: {
            keys: [...freshForms],
            fresh: direct.formsFresh || freshForms.length > 0,
          },
          inputs: {
            keys: inputsKeys,
            fresh: inputsKeys.length > 0 ||
              (direct.questionsFresh && direct.formsFresh),
          },
        };
      })()
      : row.activity;
    if (
      JSON.stringify(attention) !== JSON.stringify(row.attention) ||
      JSON.stringify(activity) !== JSON.stringify(row.activity)
    ) {
      index.upsertMetadata({ ...row, activity, attention });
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
        (entry.attention.permissions || entry.attention.questions ||
          entry.activity?.permissions?.keys.length ||
          entry.activity?.questions?.keys.length ||
          entry.activity?.forms?.keys.length ||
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
    const hasSplit = activity?.questions !== undefined ||
      activity?.forms !== undefined;
    let hasForm = false;
    if (hasSplit) {
      if (
        activity?.questions?.fresh === true && activity.questions.keys.length
      ) {
        question = true;
      }
      if (activity?.forms?.fresh === true && activity.forms.keys.length) {
        hasForm = true;
      }
    } else {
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
    }
    if (question) kinds.push("question");
    if (hasForm || formIDs.size) kinds.push("form");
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
      if (!entry || entry.deleted || entry.activityAuthority === "stale") {
        continue;
      }
      const activity = entry.activity;
      const freshPermKeys = activity?.permissions?.fresh
        ? activity.permissions.keys
        : [];
      const automatic = this.permissionRoute(id);
      const permissions = automatic === false
        ? freshPermKeys.length
        : automatic.length;
      const questions = activity?.questions !== undefined ||
          activity?.forms !== undefined
        ? (activity.questions?.fresh ? activity.questions.keys.length : 0) +
          (activity.forms?.fresh ? activity.forms.keys.length : 0)
        // Rows without split inventories publish their own combined count.
        : (activity?.inputs?.fresh ? entry.attention.questions : 0);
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
    if (
      requestID &&
      (activity?.permissions || activity?.questions || activity?.forms ||
        activity?.inputs)
    ) {
      const permissions = activity.permissions;
      const questions = activity.questions;
      const forms = activity.forms;
      const inputs = activity.inputs;
      const formKeySet = new Set(forms?.keys ?? []);
      const questionKeySet = new Set(questions?.keys ?? []);
      const permissionKeys = permissions?.keys.map((id) =>
        requestID(entry.id, "permission", id)
      );
      const questionKeys = questions?.keys.map((id) =>
        requestID(entry.id, "question", id)
      );
      const formKeys = forms?.keys.map((id) => requestID(entry.id, "form", id));
      const inputKeys = inputs?.keys.map((id) =>
        requestID(
          entry.id,
          (questions || forms) && formKeySet.has(id) && !questionKeySet.has(id)
            ? "form"
            : "question",
          id,
        )
      );
      if (
        permissionKeys?.some((id, i) => id !== permissions?.keys[i]) ||
        questionKeys?.some((id, i) => id !== questions?.keys[i]) ||
        formKeys?.some((id, i) => id !== forms?.keys[i]) ||
        inputKeys?.some((id, i) => id !== inputs?.keys[i])
      ) {
        entry = {
          ...entry,
          activity: {
            ...activity,
            ...(permissions && permissionKeys
              ? { permissions: { ...permissions, keys: permissionKeys } }
              : {}),
            ...(questions && questionKeys
              ? { questions: { ...questions, keys: questionKeys } }
              : {}),
            ...(forms && formKeys
              ? { forms: { ...forms, keys: formKeys } }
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
        ...(entry.activity?.questions
          ? { questions: entry.activity.questions }
          : {}),
        ...(entry.activity?.forms ? { forms: entry.activity.forms } : {}),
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
