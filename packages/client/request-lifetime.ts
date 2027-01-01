// SPDX-License-Identifier: LGPL-3.0-only
import {
  belongsToSession,
  type ContentOp,
  type FormAnswer,
  type FormRequest,
  type InputPhase,
  inputTransition,
  type PendingReplyResult,
  type PermissionReply,
  type PermissionRequest,
  type PublicFailure,
  type QuestionRequest,
  type ReplyResolvedAbsent,
  type SessionLookup,
} from "@otk/protocol";
import { type EntryChanges, permissionRouting } from "./entry-observations.ts";
import type { ParkDeletedInput } from "./input-guard.ts";
import type { DisclosureIdentity } from "./disclosure.ts";
import { formQuestionID } from "./forms.ts";
import { type Feedback, RequestFailure } from "./failures.ts";
import { actionFeedback, errorFeedback } from "./failure-features.ts";
import type { ClientIntent, RequestOptions } from "./requests.ts";
import type { QuestionResponse, Rpc } from "./rpc.ts";
import { createQuestionForm, type QuestionForm } from "./question-form.ts";
import type { StateFactory } from "./state.ts";

export type RequestKind = "permission" | "question" | "form";
/** Permission actions are captured adapter option IDs; other requests use their local actions. */
export type RequestResponseAction = string;
export type RequestResponse =
  & { action: RequestResponseAction; answers?: string[][] }
  & (
    | { state: "sending" }
    | { state: "refused"; feedback: Feedback; canResend: boolean }
  );
export type RequestReply =
  | { kind: "permission"; input: PermissionReply }
  | {
    kind: "question";
    input: { requestID: string; answers?: string[][] };
    keepText?(text: readonly string[]): void;
  }
  | { kind: "form"; requestID: string; answer: FormAnswer }
  | { kind: "form"; requestID: string; message?: string };
export function requestRefusal(
  response?: RequestResponse,
): Feedback | undefined {
  return response?.state === "refused" ? response.feedback : undefined;
}

/** Convert a terminal failure for a reload-restored reply receipt into a
 * non-sending refusal that unlocks the dock without fabricating lost answers. */
export function restoredReplyFailureResponse(
  action: RequestResponseAction,
  error?: PublicFailure,
): RequestResponse | undefined {
  if (!error) return undefined;
  return {
    state: "refused",
    action,
    canResend: false,
    feedback: actionFeedback(new RequestFailure(error)) ??
      errorFeedback("Response not sent")!,
  };
}
export type AttentionRequest =
  | PermissionRequest
  | QuestionRequest
  | FormRequest;

/** An interruption can retain a displayed identity, never admit a new one.
 * Candidates are verified, pending, non-dismissed lifetimes. */
export function surfaceRequest<T extends PermissionRequest | QuestionRequest>(
  candidates: readonly T[],
  previous: T | undefined,
  transport: boolean,
  ready: (request: T) => boolean,
  offered: (request: T) => boolean | undefined,
  dirty: (request: T) => boolean = () => false,
): T[] {
  const retained = previous &&
    candidates.find((request) =>
      request.id === previous.id && request.sessionID === previous.sessionID
    );
  if (!transport) return retained && dirty(retained) ? [retained] : [];
  // Loss of freshness and the readiness frame can arrive in either order.
  // An explicit absence still drops the identity from candidates entirely.
  if (retained && (!ready(retained) || offered(retained) === undefined)) {
    return [retained];
  }
  return candidates.filter((request) =>
    ready(request) && offered(request) === true
  );
}

/** PermissionRequest.kind names the tool, not the request family. */
export function attentionRequestKind(request: AttentionRequest): RequestKind {
  if ("owner" in request) return "form";
  return "questions" in request ? "question" : "permission";
}

/** The request owner, not the viewing tab (which may be its ancestor). */
export function requestDisclosureIdentity(
  server: string | undefined,
  kind: RequestKind,
  request: AttentionRequest,
): DisclosureIdentity {
  const owner = "sessionID" in request
    ? ["session", request.sessionID]
    : request.owner.kind === "session"
    ? ["session", request.owner.sessionID]
    : ["location", request.owner.directory];
  return {
    scope: JSON.stringify(["live-request", server, kind, ...owner, request.id]),
    id: request.id,
  };
}
export interface RequestLifetime extends InputPhase {
  id: string;
  kind: "permission" | "input";
  sessionID?: string;
  reason?: string;
  permission?: PermissionRequest;
  question?: QuestionRequest;
  form?: FormRequest;
  draft?: unknown;
  response?: RequestResponse;
  replyIntent?: Pick<ClientIntent, "clientID" | "key"> & {
    action: RequestResponseAction;
  };
  resolvedAbsent?: ReplyResolvedAbsent;
  scopes?: Set<string>;
  /** Client-local receipt clock of this identity; never a server timestamp. */
  arrivedAt?: number;
}
const key = (kind: RequestKind, id: string) =>
  `${kind === "permission" ? "permission" : "input"}:${id}`;
type DeletionLookup = (
  id: string,
) =>
  | (NonNullable<ReturnType<SessionLookup>> & { deleted?: unknown })
  | undefined;

function retainedText(draft: unknown): string {
  if (typeof draft === "string") return draft;
  const form = draft as import("./forms.ts").FormState | undefined;
  if (!form?.drafts) return "";
  const answers = Object.values(form.drafts).some((draft) => draft.touched)
    ? JSON.stringify(form.drafts)
    : "";
  return [answers, form.declineFeedback].filter(Boolean).join("\n");
}

type PermissionOp = Extract<ContentOp, {
  op: "permission.upsert" | "permission.remove";
}>;
type PermissionSource = {
  entry: SessionLookup;
  load: (signal: AbortSignal) => Promise<PermissionRequest[]>;
  budget?: { replayops: number; replaybytes: number };
};
type PermissionAttempt = {
  controller: AbortController;
  events: Map<string, PermissionOp>;
  liveRevision: number;
  count: number;
  bytes: number;
  routingChanged: boolean;
  expected: Map<string, readonly string[]>;
};
type PermissionRead = {
  source: PermissionSource;
  attempt?: PermissionAttempt;
  result: PromiseWithResolvers<PermissionRequest[]>;
  users: number;
};
type PermissionRecovery = {
  state: "rereading" | "failed";
  source: PermissionSource;
};
/** One identity owns authority, local presentation and retained input. Views only project it. */
export class RequestLifetimes {
  #records = new Map<string, RequestLifetime>();
  #unverified = new WeakSet<RequestLifetime>();
  #restoredReplies = new WeakSet<RequestLifetime>();
  #questionForms = new Map<string, string>();
  #consumed = new WeakSet<RequestLifetime>();
  #listeners = new Set<() => void>();
  #revision = 0;
  #batch = 0;
  #dirty = false;
  #deleted: (id: string) => boolean = () => false;
  #permissionReads = new Map<string, PermissionRead>();
  #permissionLiveRevision = 0;
  #permissionLiveOwnership = new WeakMap<RequestLifetime, number>();
  #permissionScopes = new Map<
    string,
    { ids: Set<string>; source: PermissionSource }
  >();
  #permissionRecoveries = new Map<string, PermissionRecovery>();
  constructor(
    readonly now: () => number = () => performance.now(),
    readonly retireDisclosures?: (scope: string) => void,
    readonly server?: string,
  ) {}
  #retireDisclosure(
    kind: RequestKind,
    request: AttentionRequest | undefined,
  ): void {
    if (request) {
      this.retireDisclosures?.(
        requestDisclosureIdentity(this.server, kind, request).scope,
      );
    }
  }
  #retireFolds(row: RequestLifetime): void {
    this.#retireDisclosure("permission", row.permission);
    this.#retireDisclosure("question", row.question);
    this.#retireDisclosure("form", row.form);
  }
  snapshot(): unknown {
    return [...this.#records].flatMap(([id, { response: _, ...row }]) =>
      row.draft !== undefined || row.dismissed || row.replyIntent ||
        row.resolvedAbsent
        ? [[id, row]]
        : []
    );
  }
  restore(value: unknown): void {
    for (const [key, row] of value as [string, RequestLifetime][]) {
      // Saved input is custody, not fresh server authority or a new arrival.
      const restored: RequestLifetime = { ...row, arrivedAt: undefined };
      if (row.replyIntent) {
        this.#restoredReplies.add(restored);
        restored.response = {
          state: "sending",
          action: row.replyIntent.action,
        };
      }
      this.#unverified.add(restored);
      this.#records.set(key, restored);
      if (row.form?.questionID) {
        this.#questionForms.set(row.form.questionID, row.form.id);
      }
    }
    this.#changed();
  }
  /** When a permission identity first arrived here (per-request grace). */
  arrival(id: string): number | undefined {
    return this.get("permission", id)?.arrivedAt;
  }
  get revision(): number {
    return this.#revision;
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  #changed(): void {
    if (this.#batch) {
      this.#dirty = true;
      return;
    }
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }
  #atomic(run: () => void): void {
    this.#batch++;
    try {
      run();
    } finally {
      if (--this.#batch === 0 && this.#dirty) {
        this.#dirty = false;
        this.#changed();
      }
    }
  }
  get(kind: RequestKind, id: string): RequestLifetime | undefined {
    return this.#records.get(
      key(kind, kind === "question" ? this.#questionForms.get(id) ?? id : id),
    );
  }
  /** Transcript and background delivery lease the same scoped inventory. */
  readPermissions(
    scope: string,
    entry: SessionLookup,
    load: (signal: AbortSignal) => Promise<PermissionRequest[]>,
    budget: PermissionSource["budget"],
    signal?: AbortSignal,
  ): Promise<PermissionRequest[]> {
    signal?.throwIfAborted();
    if (this.#permissionScopes.has(scope)) {
      return Promise.resolve(this.permissions(scope, entry));
    }
    let current = this.#permissionReads.get(scope);
    if (!current) {
      current = this.#startPermissionRead(scope, { entry, load, budget });
    }
    const read = current;
    read.users++;
    let cancelled: (() => void) | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (cancelled) signal?.removeEventListener("abort", cancelled);
      if (--read.users === 0 && this.#permissionReads.get(scope) === read) {
        this.#abortPermissionRead(scope, read);
        if (this.#permissionRecoveries.has(scope)) {
          this.#publishPermissionRecovery(scope, read.source, "failed");
        }
      }
    };
    return new Promise<PermissionRequest[]>((resolve, reject) => {
      if (signal) {
        cancelled = () => {
          release();
          reject(signal.reason);
        };
        signal.addEventListener("abort", cancelled, { once: true });
      }
      void read.result.promise.then(resolve, reject);
    }).finally(release);
  }
  permissionRecovery(scope: string): Feedback | undefined {
    const recovery = this.#permissionRecoveries.get(scope);
    if (!recovery) return;
    if (recovery.state === "rereading") {
      return { kind: "pending", text: "Re-reading permission requests..." };
    }
    return {
      kind: "info",
      text: "Permission requests could not be refreshed",
      action: {
        label: "Retry",
        description: "Retry loading permission requests for this session",
        run: () => {
          if (this.#permissionRecoveries.get(scope) === recovery) {
            this.#demandPermissionRecovery(scope, recovery.source);
          }
        },
      },
    };
  }
  #demandPermissionRecovery(scope: string, source: PermissionSource): void {
    const { entry, load, budget } = source;
    // Failure is published by the read owner even without an external waiter.
    void this.readPermissions(scope, entry, load, budget).catch(() => {});
  }
  #publishPermissionRecovery(
    scope: string,
    source: PermissionSource,
    state: PermissionRecovery["state"],
  ): void {
    this.#permissionRecoveries.set(scope, { state, source });
    this.#changed();
  }
  #startPermissionRead(
    scope: string,
    source: PermissionSource,
  ): PermissionRead {
    const read: PermissionRead = {
      source,
      result: Promise.withResolvers<PermissionRequest[]>(),
      users: 0,
    };
    this.#permissionReads.set(scope, read);
    const recovery = this.#permissionRecoveries.has(scope);
    if (recovery) {
      this.#permissionRecoveries.set(scope, {
        state: "rereading",
        source,
      });
    }
    this.#attemptPermissionRead(scope, read);
    if (recovery) this.#changed();
    return read;
  }
  #attemptPermissionRead(scope: string, read: PermissionRead): void {
    const attempt = read.attempt = {
      controller: new AbortController(),
      events: new Map(),
      liveRevision: this.#permissionLiveRevision,
      count: 0,
      bytes: 0,
      routingChanged: false,
      expected: new Map<string, readonly string[]>(),
    } satisfies PermissionAttempt;
    const { controller, events } = attempt;
    const { entry, load } = read.source;
    const current = () =>
      this.#permissionReads.get(scope) === read &&
      read.attempt === attempt;
    void (async () => {
      try {
        const loaded = await load(controller.signal);
        if (!current()) return;
        this.#atomic(() => {
          const rows = this.#reconcilePermissionInventory(
            loaded,
            attempt.liveRevision,
          );
          const inventorySessions = new Map(
            rows.map(({ id, sessionID }) => [id, sessionID]),
          );
          const admitted = (request: PermissionRequest) =>
            this.#permissionInScope(
              request,
              scope,
              entry,
              inventorySessions.get(request.id) === request.sessionID,
            );
          const live = [...events.values()].filter((op) =>
            op.op === "permission.remove" || admitted(op.request)
          );
          this.replace(
            "permission",
            rows.filter((row) => !events.has(row.id) && admitted(row)),
            scope,
            entry,
            live,
          );
          const inventory = this.permissions(scope, entry);
          const ids = new Set(inventory.map((r) => r.id));
          // An ancestry change may expose unobserved descendants. A fresh key
          // publication alone does not invalidate an inventory that covers it.
          if (
            ids.size && !attempt.routingChanged &&
            [...attempt.expected.values()].every((keys) =>
              keys.every((id) => ids.has(id))
            )
          ) {
            this.#permissionScopes.set(scope, {
              ids,
              source: read.source,
            });
          }
          this.#permissionReads.delete(scope);
          this.#permissionRecoveries.delete(scope);
          read.result.resolve(inventory);
        });
      } catch (error) {
        if (!current()) return;
        this.#permissionReads.delete(scope);
        if (this.#permissionRecoveries.has(scope)) {
          this.#publishPermissionRecovery(scope, read.source, "failed");
        }
        read.result.reject(error);
      }
    })();
  }
  #reconcilePermissionInventory(
    rows: readonly PermissionRequest[],
    liveRevision: number,
  ): PermissionRequest[] {
    return rows.flatMap((row) => {
      const live = this.get("permission", row.id);
      if (
        !live || (this.#permissionLiveOwnership.get(live) ?? 0) <= liveRevision
      ) {
        return [row];
      }
      // A scoped answer can prove ancestry before index credit reaches it.
      // Keep that routing proof, but never rewind the live body or owner.
      return live.sessionID === row.sessionID && live.state === "pending" &&
          live.permission
        ? [live.permission]
        : [];
    });
  }
  #abortPermissionRead(scope: string, read: PermissionRead): void {
    this.#permissionReads.delete(scope);
    const controller = read.attempt!.controller;
    controller.abort();
    read.result.reject(controller.signal.reason);
  }
  #recoverPermissionScope(
    scope: string,
    source: PermissionSource,
    overflow = false,
  ): void {
    this.#permissionScopes.delete(scope);
    const current = this.#permissionReads.get(scope);
    if (overflow && this.#permissionRecoveries.has(scope) && current) {
      this.#abortPermissionRead(scope, current);
      this.#publishPermissionRecovery(scope, current.source, "failed");
    } else {
      this.#publishPermissionRecovery(scope, source, "rereading");
      if (current) {
        const previous = current.attempt!.controller;
        current.attempt = undefined;
        previous.abort();
        this.#attemptPermissionRead(scope, current);
      } else {
        this.#demandPermissionRecovery(scope, source);
      }
    }
  }
  #journalPermission(
    read: PermissionRead,
    id: string,
    op: PermissionOp,
  ): boolean {
    const attempt = read.attempt!;
    const { budget } = read.source;
    attempt.bytes += JSON.stringify(op).length * 2;
    if (
      !budget || ++attempt.count > budget.replayops ||
      attempt.bytes > budget.replaybytes
    ) return false;
    attempt.events.set(id, op);
    return true;
  }
  /** New routing facts invalidate coverage before notification consumers run. */
  observePermissionScopes(change: EntryChanges, entry: SessionLookup): void {
    const previousEntries = new Map(
      change.changes.map(({ id, before }) => [id, before]),
    );
    const beforeEntry: SessionLookup = (id) =>
      previousEntries.has(id) ? previousEntries.get(id) : entry(id);
    const relevant = change.changes.filter(({ before, after }) => {
      const previous = permissionRouting(before);
      const current = permissionRouting(after);
      return previous?.fresh !== current?.fresh ||
        before?.parentID !== after?.parentID ||
        before?.deleted !== after?.deleted ||
        previous?.keys.length !== current?.keys.length ||
        previous?.keys.some((key, i) => key !== current?.keys[i]);
    });
    if (!relevant.length) return;
    const pending = [...this.#records.values()].flatMap((row) =>
      row.state === "pending" && row.permission ? [row.permission] : []
    );
    const recover = new Map<string, PermissionSource>();
    const overflow = new Map<string, PermissionSource>();
    for (const [scope, read] of this.#permissionReads) {
      const attempt = read.attempt!;
      for (const { id, after } of relevant) {
        const before = belongsToSession(id, scope, beforeEntry);
        const included = belongsToSession(id, scope, read.source.entry);
        if (before !== included) attempt.routingChanged = true;
        const route = included ? permissionRouting(after) : undefined;
        if (route?.fresh) attempt.expected.set(id, route.keys);
        else attempt.expected.delete(id);
      }
      for (const request of pending) {
        if (attempt.events.has(request.id)) continue;
        const before = this.#permissionRoute(request, scope, beforeEntry);
        if (
          before === "in" ||
          !this.#permissionInScope(request, scope, read.source.entry)
        ) continue;
        const row = this.get("permission", request.id)!;
        if (
          before === "unknown" &&
          (this.#permissionLiveOwnership.get(row) ?? 0) > attempt.liveRevision
        ) {
          if (
            !this.#journalPermission(read, request.id, {
              op: "permission.upsert",
              request,
            })
          ) {
            overflow.set(scope, read.source);
            break;
          }
        } else {
          recover.set(scope, read.source);
          break;
        }
      }
    }
    for (const [scope, { ids, source }] of this.#permissionScopes) {
      if (
        pending.some((request) =>
          !ids.has(request.id) &&
          this.#entersPermissionScope(request, scope, beforeEntry, source.entry)
        )
      ) recover.set(scope, source);
      for (const { id, after } of relevant) {
        const current = permissionRouting(after);
        if (
          current?.fresh && current.keys.some((key) => !ids.has(key)) &&
          belongsToSession(id, scope, entry)
        ) {
          recover.set(scope, source);
        } else if (
          [...ids].some((key) => {
            const row = this.get("permission", key);
            return row?.sessionID === id &&
              (!current?.fresh || !current.keys.includes(key) ||
                !!after?.deleted || !belongsToSession(id, scope, entry));
          })
        ) this.#permissionScopes.delete(scope);
      }
    }
    this.#atomic(() => {
      for (const [scope, source] of recover) {
        this.#recoverPermissionScope(scope, source);
      }
      for (const [scope, source] of overflow) {
        this.#recoverPermissionScope(scope, source, true);
      }
    });
  }
  #entersPermissionScope(
    request: PermissionRequest,
    scope: string,
    before: SessionLookup,
    after: SessionLookup,
  ): boolean {
    return !this.#permissionInScope(request, scope, before) &&
      this.#permissionInScope(request, scope, after);
  }
  resetPermissionScopes(
    matches: (scope: string, entry: SessionLookup) => boolean = () => true,
  ): void {
    for (const [scope, { source }] of this.#permissionScopes) {
      if (matches(scope, source.entry)) this.#permissionScopes.delete(scope);
    }
    for (const [scope, read] of this.#permissionReads) {
      if (matches(scope, read.source.entry)) {
        this.#abortPermissionRead(scope, read);
      }
    }
    for (const [scope, { source }] of this.#permissionRecoveries) {
      if (matches(scope, source.entry)) {
        this.#permissionRecoveries.delete(scope);
        this.#changed();
      }
    }
  }
  receive(op: ContentOp): void {
    if (op.op === "permission.upsert" || op.op === "permission.remove") {
      const id = op.op === "permission.upsert" ? op.request.id : op.requestID;
      this.#atomic(() => {
        const overflow = new Map<string, PermissionSource>();
        const departures = new Map<string, PermissionSource>();
        const previous = this.get("permission", id)?.permission;
        const moved = op.op === "permission.upsert" && previous &&
          previous.sessionID !== op.request.sessionID;
        for (const [scope, read] of this.#permissionReads) {
          const attempt = read.attempt!;
          const { entry } = read.source;
          if (
            moved && op.op === "permission.upsert" &&
            this.#permissionInScope(previous, scope, entry) &&
            !this.#permissionInScope(op.request, scope, entry)
          ) {
            // The old read may contain the old owner even if the destination
            // event is outside its journal. Only a fresh read can prove absence.
            departures.set(scope, read.source);
            continue;
          }
          if (
            op.op === "permission.upsert"
              ? !this.#permissionInScope(op.request, scope, entry)
              : !attempt.events.has(id) &&
                !this.#permissionScopes.get(scope)?.ids.has(id)
          ) continue;
          if (!this.#journalPermission(read, id, op)) {
            overflow.set(scope, read.source);
          }
        }
        if (op.op === "permission.upsert") {
          if (moved) this.#retirePermissionScopes(id);
          for (const [scope, { ids, source }] of this.#permissionScopes) {
            if (
              !ids.has(id) &&
              this.#permissionInScope(op.request, scope, source.entry)
            ) this.#permissionScopes.delete(scope);
          }
        }
        if (op.op === "permission.remove") this.#retirePermissionScopes(id);
        this.#receivePermission(op, id);
        for (const [scope, source] of departures) {
          this.#recoverPermissionScope(scope, source);
        }
        for (const [scope, source] of overflow) {
          this.#recoverPermissionScope(scope, source, true);
        }
      });
      return;
    }
    this.#receive(op);
  }
  #receivePermission(op: PermissionOp, id: string): void {
    this.#receive(op);
    if (op.op !== "permission.upsert") return;
    const owner = this.get("permission", id);
    // Store only recency on the owning record, even when no scope journals it.
    if (owner) {
      this.#permissionLiveOwnership.set(owner, ++this.#permissionLiveRevision);
    }
  }
  #retirePermissionScopes(id: string): void {
    for (const [scope, { ids }] of this.#permissionScopes) {
      if (ids.has(id)) this.#permissionScopes.delete(scope);
    }
  }
  #receive(op: ContentOp): void {
    const kind: RequestKind | undefined = op.op.startsWith("permission.")
      ? "permission"
      : op.op.startsWith("question.")
      ? "question"
      : op.op.startsWith("form.")
      ? "form"
      : undefined;
    if (!kind) return;
    if (
      op.op === "permission.remove" || op.op === "question.remove" ||
      op.op === "form.remove"
    ) {
      const row = this.get(kind, op.requestID);
      if (
        kind === "question" && row?.form && row.form.presentation !== "question"
      ) {
        this.#retireDisclosure("question", row.question);
        row.question = undefined;
        this.#changed();
        return;
      }
      this.retire(kind, op.requestID, "settled-remotely", "native retirement");
      return;
    }
    if (
      op.op !== "permission.upsert" && op.op !== "question.upsert" &&
      op.op !== "form.upsert"
    ) return;
    if (op.op === "form.upsert" && op.request.questionID) {
      const questionID = formQuestionID(op.request);
      if (questionID && questionID !== op.request.id) {
        const source = key("question", questionID),
          target = key("form", op.request.id);
        const question = this.#records.get(source);
        if (question && !this.#records.has(target)) {
          question.id = op.request.id;
          this.#records.set(target, question);
        }
        this.#records.delete(source);
        this.#questionForms.set(questionID, op.request.id);
      }
    }
    const previous = this.get(kind, op.request.id);
    const { phase } = inputTransition(previous, { type: "observe" });
    if (!phase) return;
    // The typed inventory owns its presentation. A lagging question inventory
    // cannot recreate the removed compatibility projection of that same input.
    if (
      op.op === "question.upsert" && previous?.form &&
      previous.form.presentation !== "question"
    ) return;
    const row: RequestLifetime = previous ??
      {
        id: op.request.id,
        kind: kind === "permission" ? "permission" : "input",
        ...phase,
        arrivedAt: this.now(),
      };
    const preceding = kind === "permission"
      ? row.permission
      : kind === "question"
      ? row.question
      : row.form;
    if (
      preceding &&
      requestDisclosureIdentity(this.server, kind, preceding).scope !==
        requestDisclosureIdentity(this.server, kind, op.request).scope
    ) this.#retireDisclosure(kind, preceding);
    if (op.op === "permission.upsert") {
      if (row.sessionID !== op.request.sessionID) row.scopes = undefined;
      row.permission = op.request;
      row.sessionID = op.request.sessionID;
    }
    if (op.op === "question.upsert") {
      row.question = op.request;
      row.sessionID = op.request.sessionID;
    }
    if (op.op === "form.upsert") {
      const question = row.question;
      row.form = op.request;
      row.sessionID = op.request.owner.kind === "session"
        ? op.request.owner.sessionID
        : undefined;
      if (op.request.presentation !== "question") row.question = undefined;
      else if (row.sessionID) {
        row.question = {
          id: formQuestionID(op.request)!,
          sessionID: row.sessionID,
          questions: op.request.fields.map((field) => ({
            header: field.title,
            text: field.description ?? field.title ?? field.key,
            options: field.type === "string" || field.type === "multiselect"
              ? field.options?.map((option) => ({
                label: option.label,
                description: option.description,
              })) ?? []
              : [],
            multiple: field.type === "multiselect",
            custom: (field.type === "string" || field.type === "multiselect") &&
              !!field.custom,
          })),
        };
      }
      if (question && row.question?.sessionID !== question.sessionID) {
        this.#retireDisclosure("question", question);
      }
    }
    if (row.sessionID && this.#deleted(row.sessionID)) {
      Object.assign(
        row,
        inputTransition(row, { type: "settle", state: "retired" }).phase,
      );
      row.response = undefined;
      row.reason = "session deleted";
      this.#retireFolds(row);
    }
    this.#unverified.delete(row);
    this.#records.set(key(kind, row.id), row);
    this.#changed();
  }
  retire(
    kind: RequestKind,
    id: string,
    state: "settled-remotely" | "retired",
    reason: string,
  ): void {
    this.#retire(kind, id, state, reason);
  }
  /** Capture before sending. Native retirement may win delivery order, but a
   * confirmed reply consumes only its submitted draft, never a newer one. */
  settlement(kind: RequestKind, id: string): () => void {
    const row = this.get(kind, id), draft = row?.draft;
    return () => {
      if (!row || this.get(kind, id) !== row || this.#consumed.has(row)) return;
      this.#atomic(() => {
        if (row.draft === draft) {
          row.draft = undefined;
          this.#consumed.add(row);
        }
        row.replyIntent = undefined;
        this.#retire(kind, id, "settled-locally", "local response confirmed");
        this.#changed();
      });
    };
  }
  /** Publish against the native request identity before admission or I/O. */
  async respond(
    kind: RequestKind,
    id: string,
    action: RequestResponseAction,
    send: () => Promise<unknown>,
    answers?: string[][],
    intent?: ClientIntent,
  ): Promise<void> {
    const row = this.get(kind, id);
    if (row?.state !== "pending" || row.response?.state === "sending") return;
    const response: RequestResponse = { state: "sending", action, answers };
    const settle = this.settlement(kind, id);
    if (intent) {
      row.replyIntent = { clientID: intent.clientID, key: intent.key, action };
    }
    row.response = response;
    this.#changed();
    try {
      const result = await send();
      if (isReplyResolvedAbsent(result)) this.#resolveAbsent(kind, row, result);
      else settle();
    } catch (cause) {
      if (row.replyIntent?.key === intent?.key) row.replyIntent = undefined;
      if (this.get(kind, id) !== row || row.response !== response) return;
      row.response = {
        state: "refused",
        action,
        answers,
        canResend: cause instanceof RequestFailure &&
          cause.failure.retry === "new-intent",
        feedback: actionFeedback(cause) ?? errorFeedback("Response not sent")!,
      };
      this.#changed();
      throw cause;
    }
  }
  #resolveAbsent(
    kind: RequestKind,
    row: RequestLifetime,
    result: ReplyResolvedAbsent,
  ): void {
    if (this.get(kind, row.id) !== row || row.resolvedAbsent) return;
    this.#atomic(() => {
      row.resolvedAbsent = result;
      row.replyIntent = undefined;
      this.#retire(kind, row.id, "settled-remotely", "resolved-absent");
      this.#changed();
    });
  }
  /** Managed reload hands the captured identity back to the original receipt. */
  receiveReplyResult(
    state: Readonly<import("./requests.ts").OperationState>,
    result?: unknown,
  ): void {
    if (
      state.phase !== "succeeded" && state.phase !== "failed" &&
      state.phase !== "released"
    ) return;
    const kind = state.method === "permission.reply"
      ? "permission"
      : state.method === "question.reply" || state.method === "question.reject"
      ? "question"
      : undefined;
    if (!kind) return;
    for (const row of this.#records.values()) {
      const intent = row.replyIntent;
      if (
        intent?.key !== state.ref.key || intent.clientID !== state.ref.clientID
      ) continue;
      if (!this.#restoredReplies.has(row)) return;
      this.#restoredReplies.delete(row);
      if (isReplyResolvedAbsent(result)) this.#resolveAbsent(kind, row, result);
      else if (state.phase === "succeeded") {
        this.settlement(kind, row.id)();
        row.replyIntent = undefined;
        this.#changed();
      } else if (state.phase === "failed") {
        row.replyIntent = undefined;
        row.response = restoredReplyFailureResponse(intent.action, state.error);
        this.#changed();
      } else if (state.phase === "released") {
        row.replyIntent = undefined;
        row.response = undefined;
        this.#changed();
      }
      return;
    }
  }
  dispatch(
    reply: RequestReply,
    rpc: Pick<Rpc, "call">,
    options?: RequestOptions,
    admit: (send: () => Promise<unknown>) => Promise<unknown> = (send) =>
      send(),
  ): Promise<void> {
    if (reply.kind === "permission") {
      const { input } = reply;
      return this.respond(
        "permission",
        input.requestID,
        input.optionId,
        () => admit(() => rpc.call("permission.reply", input, options)),
        undefined,
        options?.intent,
      );
    }
    if (reply.kind === "question") {
      const requestID = reply.input.requestID;
      const answers = reply.input.answers?.map((items) => [...items]);
      const dismiss = async () => {
        const request = this.get("question", requestID)?.question;
        if (request && reply.keepText) {
          this.questionForm(request).moveOwnAnswers(reply.keepText);
        }
        return await rpc.call("question.reject", { requestID }, options);
      };
      return this.respond(
        "question",
        requestID,
        answers ? "answer" : "dismiss",
        () =>
          admit(() =>
            answers
              ? rpc.call("question.reply", { requestID, answers }, options)
              : dismiss()
          ),
        answers,
        options?.intent,
      );
    }
    if ("answer" in reply) {
      const { requestID, answer } = reply;
      return this.respond(
        "form",
        requestID,
        "answer",
        () =>
          admit(() => rpc.call("form.reply", { requestID, answer }, options)),
      );
    }
    const { requestID, message } = reply;
    return this.respond(
      "form",
      requestID,
      "decline",
      () =>
        admit(() => rpc.call("form.cancel", { requestID, message }, options)),
    );
  }
  #questionModels = new WeakMap<RequestLifetime, QuestionForm>();
  questionForm(request: QuestionRequest, factory?: StateFactory): QuestionForm {
    const row = this.get("question", request.id);
    if (!row) return createQuestionForm(request, factory, this);
    let form = this.#questionModels.get(row);
    if (!form) {
      form = createQuestionForm(request, factory, this);
      this.#questionModels.set(row, form);
    }
    return form;
  }
  questionResponse(id: string): QuestionResponse | undefined {
    const response = this.get("question", id)?.response;
    if (response?.state === "sending") {
      return {
        state: "sending",
        answers: response.answers,
      };
    }
    if (response?.state === "refused") {
      return {
        state: "failed",
        answers: response.answers,
        feedback: response.feedback,
        canResend: response.canResend,
      };
    }
  }
  #retire(
    kind: RequestKind,
    id: string,
    state: Exclude<RequestLifetime["state"], "pending">,
    reason: string,
  ): void {
    const previous = this.get(kind, id);
    const { phase } = inputTransition(previous, { type: "settle", state });
    if (!phase) return;
    const row: RequestLifetime = previous ??
      { id, kind: kind === "permission" ? "permission" : "input", ...phase };
    if (kind === "permission") this.#retirePermissionScopes(id);
    Object.assign(row, phase);
    row.response = undefined;
    if (state === "settled-locally") row.replyIntent = undefined;
    row.reason = reason;
    this.#records.set(key(kind, row.id), row);
    this.#retireFolds(row);
    this.#changed();
  }
  dismiss(kind: RequestKind, id: string): void {
    this.#present(kind, id, "dismiss");
  }
  show(kind: RequestKind, id: string): void {
    this.#present(kind, id, "show");
  }
  #present(kind: RequestKind, id: string, type: "dismiss" | "show"): void {
    const row = this.get(kind, id);
    const { phase } = inputTransition(row, { type });
    if (row && phase) {
      Object.assign(row, phase);
      this.#changed();
    }
  }
  draft(kind: RequestKind, id: string, value?: unknown): unknown {
    const row = this.get(kind, id);
    if (
      row && arguments.length === 3 &&
      (value === undefined ||
        row.state !== "settled-locally" && !this.#consumed.has(row))
    ) row.draft = value;
    return row?.draft;
  }
  getFormDraft(id: string): import("./forms.ts").FormState | undefined {
    return this.draft("form", id) as import("./forms.ts").FormState | undefined;
  }
  saveFormDraft(id: string, value: import("./forms.ts").FormState): void {
    this.draft("form", id, value);
  }
  forgetFormDraft(id: string): void {
    this.draft("form", id, undefined);
  }
  /** Capture canonical unsent input even when retirement unmounted its view
   * before the session tombstone arrived. Consent consumes this exact scope. */
  retention(
    scope: string,
    entry: SessionLookup,
  ): import("./input-guard.ts").InputRetention {
    const rows = [...this.#records.values()].filter((row) =>
      this.#inScope(row, scope, entry) && row.draft !== undefined
    );
    const captured = rows.map((row) => ({ row, draft: row.draft }));
    const inputs = new Map<string, string[]>();
    for (const { row, draft } of captured) {
      const value = retainedText(draft);
      if (!value) continue;
      const owner = row.permission
        ? "permissions"
        : row.question
        ? "questions"
        : "forms";
      const values = inputs.get(owner) ?? [];
      values.push(value);
      inputs.set(owner, values);
    }
    return {
      owners: ["permissions", "questions", "forms"],
      inputs: [...inputs].map(([owner, values]) => ({
        owner,
        value: values.join("\n"),
      })),
      discard: () => {
        for (const { row, draft } of captured) {
          if (row.draft === draft) row.draft = undefined;
        }
      },
    };
  }
  /** Transfer individual values, not the grouped display (which can include
   * active helpers). A claimed descendant requires deletion and ancestry proof. */
  transferDeleted(
    scope: string,
    entry: DeletionLookup,
    park: ParkDeletedInput,
  ): void {
    if (!entry(scope)?.deleted) return;
    const capture = [...this.#records].filter(([, row]) =>
      row.sessionID && entry(row.sessionID)?.deleted &&
      belongsToSession(row.sessionID, scope, entry) && !this.#consumed.has(row)
    ).map(([id, row]) => ({ id, row, draft: row.draft }));
    const inputs = capture.map(({ draft }) => retainedText(draft)).filter(
      (text) => text !== "",
    );
    this.#atomic(() => {
      park(inputs, () => {
        for (const { id, row, draft } of capture) {
          if (
            this.#records.get(id) !== row || row.draft !== draft ||
            this.#consumed.has(row)
          ) continue;
          row.draft = undefined;
          this.#consumed.add(row);
          this.#retire(
            row.kind === "permission" ? "permission" : "form",
            row.id,
            "retired",
            "session deleted",
          );
          this.#changed();
        }
      });
    });
  }
  retireSessions(deleted: (id: string) => boolean): void {
    this.#deleted = deleted;
    let changed = false;
    for (const row of this.#records.values()) {
      if (row.state === "pending" && row.sessionID && deleted(row.sessionID)) {
        row.state = "retired";
        row.response = undefined;
        row.reason = "session deleted";
        this.#retireFolds(row);
        changed = true;
      }
    }
    if (changed) this.#changed();
  }
  replace(
    kind: RequestKind,
    rows: readonly (PermissionRequest | QuestionRequest | FormRequest)[],
    scope?: string,
    entry: SessionLookup = () => undefined,
    live: readonly ContentOp[] = [],
  ): void {
    this.#atomic(() => {
      const inventory = new Map(rows.map((row) => [row.id, row]));
      for (const op of live) {
        if (op.op === `${kind}.upsert` && "request" in op) {
          inventory.set(
            op.request.id,
            op.request as PermissionRequest | QuestionRequest | FormRequest,
          );
        } else if (op.op === `${kind}.remove` && "requestID" in op) {
          inventory.delete(op.requestID);
        }
      }
      rows = [...inventory.values()];
      const ids = new Set(rows.map((row) => row.id));
      for (const row of this.#records.values()) {
        const present = kind === "permission"
          ? row.permission
          : kind === "question"
          ? row.question
          : row.form;
        if (
          row.state === "pending" && present &&
          (!scope ||
            this.#inScope(row, scope, entry)) &&
          !ids.has(present.id)
        ) {
          this.retire(
            kind,
            present.id,
            "retired",
            "authoritative inventory absence",
          );
        }
      }
      for (const request of rows) {
        this.#receive({ op: `${kind}.upsert`, request } as ContentOp);
        const row = this.get(kind, request.id);
        if (scope && row) (row.scopes ??= new Set()).add(scope);
      }
      this.#changed();
    });
  }
  #permissionInScope(
    request: PermissionRequest,
    scope: string,
    entry: SessionLookup,
    inventory = false,
  ): boolean {
    return this.#permissionRoute(request, scope, entry, inventory) === "in";
  }
  #permissionRoute(
    request: PermissionRequest,
    scope: string,
    entry: SessionLookup,
    inventory = false,
  ): "in" | "unknown" | "outside" {
    if (this.#deleted(request.sessionID)) return "outside";
    const prior = this.get("permission", request.id);
    return this.#scopeRoute(
      {
        sessionID: request.sessionID,
        scopes: prior?.sessionID === request.sessionID
          ? prior.scopes
          : undefined,
      },
      scope,
      entry,
      inventory,
    );
  }
  #inScope(
    row: Pick<RequestLifetime, "sessionID" | "scopes">,
    scope: string,
    entry: SessionLookup,
    inventory = false,
  ): boolean {
    return this.#scopeRoute(row, scope, entry, inventory) === "in";
  }
  #scopeRoute(
    row: Pick<RequestLifetime, "sessionID" | "scopes">,
    scope: string,
    entry: SessionLookup,
    inventory: boolean,
  ): "in" | "unknown" | "outside" {
    if (!row.sessionID) return "outside";
    // A successful inventory bridges missing ancestry, not a later proven move.
    const seen = new Set<string>();
    let id: string | undefined = row.sessionID;
    while (id && !seen.has(id)) {
      if (id === scope) return "in";
      seen.add(id);
      const known = entry(id);
      if (!known) return inventory || row.scopes?.has(scope) ? "in" : "unknown";
      id = known.parentID;
    }
    return "outside";
  }
  #pending(
    scope?: string,
    entry: SessionLookup = () => undefined,
    presentation = false,
  ): RequestLifetime[] {
    return [...this.#records.values()].filter((row) =>
      this.#verifiedPending(row) && (!presentation || !row.dismissed) &&
      (!scope || this.#inScope(row, scope, entry))
    );
  }
  #verifiedPending(row: RequestLifetime): boolean {
    return row.state === "pending" && !this.#unverified.has(row);
  }
  permissions(
    scope?: string,
    entry?: SessionLookup,
    presentation = false,
  ): PermissionRequest[] {
    return this.#pending(scope, entry, presentation).flatMap((row) =>
      row.permission ? [row.permission] : []
    ).sort((a, b) => a.time - b.time);
  }
  questions(
    scope?: string,
    entry?: SessionLookup,
    presentation = false,
  ): QuestionRequest[] {
    return this.#pending(scope, entry, presentation).flatMap((row) =>
      row.question ? [row.question] : []
    ).sort((a, b) => a.id.localeCompare(b.id));
  }
  forms(
    scope?: string,
    entry?: SessionLookup,
    presentation = false,
  ): FormRequest[] {
    return this.#pending(scope, entry, presentation).flatMap((row) =>
      row.form ? [row.form] : []
    );
  }
  dismissed(scope: string, entry: SessionLookup): RequestLifetime[] {
    return this.#pending(scope, entry).filter((row) => row.dismissed);
  }
  /** Only an unresolved result needs copy; the correlated tool renders itself. */
  absentReplies(scope: string, entry: SessionLookup): RequestLifetime[] {
    return [...this.#records.values()].filter((row) =>
      row.resolvedAbsent && !row.resolvedAbsent.transcript &&
      this.#inScope(row, scope, entry) && !!row.sessionID &&
      !this.#deleted(row.sessionID)
    );
  }
}

export function isReplyResolvedAbsent(
  result: unknown,
): result is Exclude<PendingReplyResult, null> {
  return !!result && typeof result === "object" &&
    "state" in result && result.state === "resolved-absent";
}

export function absentReplyText(row: RequestLifetime): string[] {
  if (typeof row.draft === "string") return row.draft ? [row.draft] : [];
  const form = row.draft as import("./forms.ts").FormState | undefined;
  return Object.values(form?.drafts ?? {}).flatMap((draft) =>
    draft.choice?.own ? [draft.choice.own] : []
  );
}
