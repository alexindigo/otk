// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type OutboxPrompt,
  promptBranchBoundary,
  randomID,
} from "@otk/protocol";
import { createSavedBranchRepository } from "./saved-branch-repository.ts";
import { isRealPrompt, MESSAGE_PAGE_SIZE } from "@otk/protocol";
import type {
  ContentSession,
  HistoryEntry,
  Message,
  MessagePage,
  NativeSource,
  NativeSourceView,
  PromptPart,
  RevertInfo,
} from "@otk/protocol";
import type { Draft, Drafts } from "./drafts.ts";
import { sessionKey } from "./index.ts";
import { hasDraftContent } from "./draft-content.ts";
import { historyDraft } from "./prompt-history.ts";
import { RequestFailure } from "./failures.ts";
import type { ClientIntent } from "./requests.ts";
import {
  admittedIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";
import {
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import type { FeedbackOwner } from "./failures.ts";
import type { Selection } from "./session.ts";
import { createState, type StateFactory } from "./state.ts";
import type { ServerResources } from "./server-resources.ts";
import type { TranscriptsOwner } from "./transcripts.ts";
import { branchDraftLabel, branchDraftLabels } from "./branch-draft-labels.ts";
import {
  type BranchArchive,
  packBranch,
  unpackBranch,
} from "./branch-archive-codec.ts";

export interface SavedBranch {
  summary?: import("@otk/protocol").SavedBranchSummary;
  materialized?: boolean;
  capturedIDs?: readonly string[];
  id: string;
  boundary: string;
  created: number;
  session: ContentSession;
  messages: Message[];
  turns: MessagePage["turns"];
  prompts: { messageID: string; entry: HistoryEntry }[];
  drafts: { label: string; value: Draft }[];
  pending: boolean;
  committedAt?: number;
  /** Measured localStorage UTF-16 bytes, including its key. */
  bytes: number;
}
export interface BranchHistoryState {
  target?: Selection;
  branches: SavedBranch[];
  opened?: string;
  pending: boolean;
  opening?: string;
  deleting?: readonly string[];
  error?: FailureValue;
  choice?: { branchID: string; label: string; draft: Draft };
  permanence?: {
    boundaryID: string;
    saving: boolean;
    error: FailureValue;
    causeID?: string;
  };
  recovery?: { boundaryID: string; restored: boolean };
}
export interface BranchSendPermit {
  target: Selection;
  record?: Pick<RevertInfo, "boundaryID" | "messageIDs">;
  discard?: boolean;
  consentBoundary?: string;
}
export interface BranchHistory {
  readonly state: BranchHistoryState;
  /** A capability limitation, not a failed preservation attempt. */
  preservationWarning(): string | undefined;
  viewingLive(): boolean;
  select(target: Selection | undefined): void;
  /** Every archive acquisition is scoped by the staged revert's ID record. */
  prepare(
    target: Selection,
    boundary: string,
    record: RevertInfo,
  ): Promise<void>;
  beforeCommit(
    target: Selection,
    label?: string,
    permit?: BranchSendPermit,
    draft?: Draft,
  ): Promise<void>;
  beforeSend(target: Selection, captured?: Draft): Promise<BranchSendPermit>;
  outboxScope(target: Selection): OutboxPrompt["branchScope"];
  saveCopy(target?: Selection): Promise<void>;
  retryCopy(): Promise<void>;
  refreshSaved(target: Selection): void;
  hydrateRollback(target: Selection, id: string): Promise<void>;
  keepWithoutCopy(): void;
  ownsFailure(cause: unknown): boolean;
  sendAnyway(target?: Selection): Promise<void>;
  heldChoices(): { target: Selection; id: string; feedback: FailureValue }[];
  cancelSend(target?: Selection): void;
  stageEnded(target: Selection): void;
  committed(target: Selection, boundaryID: string, at: number): void;
  restored(target: Selection): void | Promise<void>;
  finished(target: Selection): readonly SavedBranch[];
  open(id?: string): void;
  reuse(branchID: string, draft: Draft, label: string): void | Promise<void>;
  choose(saved: boolean): void | Promise<void>;
  delete(id: string): void;
  fail(cause: unknown): void;
  dismissError(diagnosticID: string): void;
  subscribe(listener: () => void): () => void;
}
type StoredDraft = { label: string; value: Draft; defaultVariant: boolean };
interface CaptureDrafts {
  original: Draft;
  atRevert: Draft;
  restored?: { current: Draft; edited: boolean };
}
type StoredBranch = Omit<SavedBranch, "drafts"> & {
  schema: 1;
  replaced?: boolean; // Legacy inference, never read as evidence.
  drafts: StoredDraft[];
};
const root = "otk.branch-history.v1/";
const same = (a: Selection | undefined, b: Selection) =>
  a?.sidecarId === b.sidecarId && a.sessionID === b.sessionID;
const draftKey = (t: Selection) => sessionKey(t.sidecarId, t.sessionID);
const occupied = (d: Draft) => hasDraftContent(d) || !!d.editor;
const sameDraft = (a: Draft, b: Draft) =>
  JSON.stringify(storedDraft("", a)) === JSON.stringify(storedDraft("", b));
export function savedBranchMatches(
  branch: SavedBranch,
  record: RevertInfo,
): boolean {
  return branch.pending && branch.boundary === record.boundaryID &&
    record.messageIDs.every((id) =>
      branch.capturedIDs?.includes(id) ??
        branch.messages.some((message) => message.id === id)
    );
}
export function isReplaced(branch: SavedBranch): boolean {
  return branch.committedAt !== undefined;
}
function storedDraft(label: string, value: Draft): StoredDraft {
  return {
    label: branchDraftLabel(label),
    value,
    defaultVariant: Object.hasOwn(value, "variant") &&
      value.variant === undefined,
  };
}
/** Framework bindings may supply proxies; take a plain owned snapshot while
 * preserving the draft's explicit Default variant semantics. */
function cloneDraft(value: Draft): Draft {
  const stored = parseJson(
    JSON.stringify(storedDraft("", value)),
  ) as StoredDraft;
  return stored.defaultVariant
    ? { ...stored.value, variant: undefined }
    : stored.value;
}
function encode(branch: SavedBranch): string {
  // Keep the measurement outside the intern table: its digit count has a stable
  // fixed point even when it happens to equal another number in the content.
  const { bytes, ...content } = branch;
  return JSON.stringify({
    ...packBranch({
      ...content,
      schema: 1,
      drafts: branch.drafts.map((d) => storedDraft(d.label, d.value)),
    }),
    bytes,
  });
}
function decode(raw: string): SavedBranch {
  const parsed = parseJson<(BranchArchive | StoredBranch) & { bytes?: number }>(
    raw,
  );
  const value = (parsed.schema === 2
    ? {
      ...unpackBranch(parsed as BranchArchive) as StoredBranch,
      ...(typeof parsed.bytes === "number" ? { bytes: parsed.bytes } : {}),
    }
    : parsed) as StoredBranch;
  if (
    value.schema !== 1 || typeof value.id !== "string" ||
    !Array.isArray(value.messages) ||
    !Array.isArray(value.prompts) || !Array.isArray(value.drafts) ||
    !value.session ||
    typeof value.boundary !== "string" || typeof value.created !== "number"
  ) {
    throw new Error("Invalid saved branch");
  }
  // Old archives retain real records: normalize the read projection by identity,
  // never by their old count, without rewriting the stored browser data.
  const revert = value.session.revert;
  const legacyBoundary = revert && Reflect.get(revert, "messageID");
  const at = value.messages.findIndex((m) => m.id === legacyBoundary);
  const session =
    revert && !revert.boundaryID && typeof legacyBoundary === "string"
      ? {
        ...value.session,
        revert: {
          boundaryID: legacyBoundary,
          messageIDs: at < 0 ? [] : value.messages.slice(at).map((m) => m.id),
          files: revert.files,
        },
      }
      : value.session;
  const { replaced: _legacy, committedAt, ...branch } = value;
  return {
    ...branch,
    ...(Number.isFinite(committedAt) ? { committedAt } : {}),
    session,
    drafts: value.drafts.map((d) => ({
      label: branchDraftLabel(d.label),
      value: d.defaultVariant ? { ...d.value, variant: undefined } : d.value,
    })),
  };
}
/** Staging is reversible; one background capture gates every committing path.
 * Archive pages include native retained history hidden from the live view. */
export function createBranchHistory(options: {
  archive?(
    target: Selection,
  ): ReturnType<ReturnType<typeof createSavedBranchRepository>>;
  deleteCustody?(target: Selection): {
    intent(): ClientIntent;
    storage: ReturnType<typeof intentWriteThrough<string>>;
  } | undefined;
  storage:
    | Pick<
      Storage,
      "getItem" | "setItem" | "removeItem" | "key" | "length"
    >
    | null;
  server(target: Selection): string;
  supportsHistory?(target: Selection): boolean;
  title?(target: Selection): string | undefined;
  feedback?(target: Selection): FeedbackOwner;
  reportOperation?: OperationReportPort;
  drafts: Drafts;
  page(
    target: Selection,
    before?: string,
    signal?: AbortSignal,
    scope?: import("@otk/protocol").MessageSnapshotScope,
  ): Promise<MessagePage>;
  prompt(
    target: Selection,
    messageID: string,
    signal?: AbortSignal,
  ): Promise<HistoryEntry | null>;
  source(
    target: Selection,
    ref: string,
    signal?: AbortSignal,
  ): Promise<NativeSourceView>;
  concurrency?(target: Selection): number;
  attachments(parts: PromptPart[], sidecarId: string): Promise<PromptPart[]>;
  session(target: Selection): Promise<ContentSession>;
  /** An acquired baseline is enough for pre-publication admission. Dispatch
   * still reads native state and validates the invocation's exact permit. */
  current?(target: Selection): ContentSession | undefined;
  factory?: StateFactory;
}): BranchHistory {
  const store = (options.factory ?? createState)<BranchHistoryState>({
    branches: [],
    pending: false,
  });
  let selected: Selection | undefined;
  let selectionLoad: AbortController | undefined;
  let opening: AbortController | undefined;
  const archiveRows = new Map<string, SavedBranch[]>();
  type Deletion = HeldIntent<string> & { started?: true };
  const deletions = new Map<string, Map<string, IntentFlight<Deletion>>>();
  const removed = new Map<string, Set<string>>();
  const captures = new Map<
    string,
    {
      controller: AbortController;
      promise: Promise<void>;
      boundary: string;
      drafts: CaptureDrafts;
      record: RevertInfo;
      restoring: boolean;
    }
  >();
  // Revert identity and promised draft retention outlive individual capture jobs.
  const records = new Map<
    string,
    { record: RevertInfo; drafts: CaptureDrafts; restoring: boolean }
  >();
  const recoveries = new Map<
    string,
    NonNullable<BranchHistoryState["recovery"]>
  >();
  const publishRecovery = (t: Selection) => {
    if (same(selected, t)) {
      store.update((s) => {
        s.recovery = recoveries.get(draftKey(t));
      });
    }
  };
  const clearRecovery = (t: Selection) => {
    recoveries.delete(draftKey(t));
    publishRecovery(t);
  };
  const failures = new Map<string, RequestFailure>();
  const failureReports = new Map<string, () => void>();
  const retireFailureReport = (t: Selection) => {
    const key = draftKey(t), retire = failureReports.get(key);
    failureReports.delete(key);
    retire?.();
  };
  type SendChoice = {
    id: string;
    target: Selection;
    record: RevertInfo;
    draft: Draft;
    choice: NonNullable<BranchHistoryState["permanence"]>;
    wait: ReturnType<typeof Promise.withResolvers<BranchSendPermit>>;
  };
  const sends = new Map<string, SendChoice>();
  const currentSend = (t = selected) => t && sends.get(draftKey(t));
  const ownsSend = (pending: SendChoice) =>
    currentSend(pending.target) === pending;
  const publishSend = (t: Selection) => {
    store.update((s) => {
      if (same(selected, t)) {
        s.permanence = currentSend(t)?.choice;
      }
    });
  };
  const retireSend = (pending: SendChoice): boolean => {
    if (!ownsSend(pending)) return false;
    const t = pending.target;
    sends.delete(draftKey(t));
    publishSend(t);
    return true;
  };
  const rejectSend = (pending: SendChoice) => {
    if (!retireSend(pending)) return;
    pending.wait.reject(
      new DOMException(
        "The staged revert changed or Send was canceled",
        "AbortError",
      ),
    );
  };
  const cancelSend = (t = selected) => {
    const pending = currentSend(t);
    if (pending) rejectSend(pending);
  };
  const matchesPermit = (
    t: Selection,
    permit: BranchSendPermit,
    record: RevertInfo | undefined,
  ) =>
    same(permit.target, t) &&
    permit.record?.boundaryID === record?.boundaryID &&
    JSON.stringify(permit.record?.messageIDs) ===
      JSON.stringify(record?.messageIDs);
  const allowSend = async (pending: SendChoice, discard: boolean) => {
    if (!ownsSend(pending)) return;
    const t = pending.target;
    const permit: BranchSendPermit = {
      target: pending.target,
      discard,
      record: {
        boundaryID: pending.record.boundaryID,
        messageIDs: [...pending.record.messageIDs],
      },
    };
    const session = await options.session(t);
    if (!matchesPermit(t, permit, session.revert)) {
      rejectSend(pending);
      return;
    }
    if (!retireSend(pending)) return;
    clearFailure(t);
    clearRecovery(t);
    pending.wait.resolve(
      discard
        ? {
          ...permit,
          consentBoundary: promptBranchBoundary(session) ?? undefined,
        }
        : permit,
    );
  };
  const clearFailure = (t: Selection) => {
    retireFailureReport(t);
    const failure = failures.get(draftKey(t)), feedback = options.feedback?.(t);
    if (
      failure &&
      feedback?.current()?.diagnosticID === failure.failure.diagnosticID
    ) feedback.clear();
    failures.delete(draftKey(t));
  };
  const supportsHistory = (t: Selection) =>
    options.supportsHistory?.(t) ?? true;
  const prefix = (t: Selection) =>
    root +
    encodeURIComponent(JSON.stringify([options.server(t), t.sessionID])) + "/";
  const publishFailure = (t: Selection, error: RequestFailure) => {
    const key = draftKey(t);
    if (failures.get(key) === error) return;
    retireFailureReport(t);
    failures.set(key, error);
    if (!currentSend(t)) {
      const retire = options.reportOperation?.(operationFailure(error));
      if (retire) failureReports.set(key, retire);
    }
    options.feedback?.(t).fail(error);
    if (same(selected, t)) {
      store.update((s) => {
        s.error = failureValue(error);
      });
    }
  };
  const fail = (
    t: Selection,
    reason: string,
    recovery: string,
    actionLabel = "Saving the earlier conversation",
    details?: string,
  ) => {
    const error = new RequestFailure({
      code: "branch-history.storage",
      retry: "new-intent",
      diagnosticID: randomID(),
      facts: {
        actionLabel,
        target: {
          sidecarId: t.sidecarId,
          sessionID: t.sessionID,
          label: options.title?.(t),
        },
        reason,
        recovery,
        details,
      },
    });
    publishFailure(t, error);
    return error;
  };
  const load = (t: Selection): SavedBranch[] => {
    if (options.archive) return archiveRows.get(draftKey(t)) ?? [];
    if (!options.storage) return [];
    try {
      const result: SavedBranch[] = [], start = prefix(t);
      for (let i = 0; i < options.storage.length; i++) {
        const key = options.storage.key(i);
        if (!key?.startsWith(start)) continue;
        const raw = options.storage.getItem(key);
        if (raw !== null) result.push(decode(raw));
      }
      return result.sort((a, b) =>
        b.created - a.created || b.id.localeCompare(a.id)
      );
    } catch {
      throw fail(
        t,
        "Saved earlier conversations could not be read. No stored data was changed.",
        "Check storage access, then reopen this session.",
        "Opening saved earlier conversations",
        "Browser localStorage is unavailable. No stored data was changed.",
      );
    }
  };
  const fromSummary = (
    summary: import("@otk/protocol").SavedBranchSummary,
  ): SavedBranch => ({
    ...summary,
    summary,
    session: {
      id: summary.session,
      directory: "",
      title: "",
      projectID: "",
      archived: false,
      time: { created: summary.created, updated: summary.created },
    },
    messages: [],
    turns: {},
    prompts: [],
    drafts: [],
  });
  const loadedBranch = async (
    t: Selection,
    row: SavedBranch,
    signal?: AbortSignal,
  ): Promise<SavedBranch> => {
    if (!row.summary || row.materialized) return row;
    const records = await options.archive!(t).read(row.summary, signal);
    const branch = {
      ...row,
      messages: [] as Message[],
      prompts: [] as SavedBranch["prompts"],
      drafts: [] as SavedBranch["drafts"],
      turns: {} as SavedBranch["turns"],
    };
    for (const { type, value } of records) {
      if (type === "legacy") {
        const legacy = decode(value as string);
        Object.assign(branch, legacy, {
          summary: row.summary,
          bytes: row.summary.bytes,
          pending: row.summary.pending,
          committedAt: row.summary.committedAt,
        });
      }
      if (type === "session") branch.session = value as ContentSession;
      if (type === "message") branch.messages.push(value as Message);
      if (type === "prompt") {
        branch.prompts.push(value as SavedBranch["prompts"][number]);
      }
      if (type === "turn") {
        const [id, turn] = value as [string, SavedBranch["turns"][string]];
        branch.turns[id] = turn;
      }
      if (type === "draft") {
        const saved = value as StoredDraft;
        branch.drafts.push({
          label: saved.label,
          value: saved.defaultVariant
            ? { ...saved.value, variant: undefined }
            : saved.value,
        });
      }
    }
    branch.materialized = true;
    return branch;
  };
  const retainPublished = (t: Selection, branch: SavedBranch) => {
    archiveRows.set(
      draftKey(t),
      [
        branch,
        ...load(t).filter((b) => b.id !== branch.id),
      ].sort((a, b) => b.created - a.created || b.id.localeCompare(a.id)),
    );
    refresh(t);
  };
  const readIndex = async (t: Selection, signal?: AbortSignal) => {
    const archive = options.archive?.(t);
    if (!archive || !supportsHistory(t)) return;
    const rows = await archive.list(t.sessionID, signal);
    signal?.throwIfAborted();
    const previous = new Map(load(t).map((b) => [b.id, b]));
    archiveRows.set(
      draftKey(t),
      rows.filter(({ id }) => !removed.get(draftKey(t))?.has(id)).map(
        (summary) => {
          const old = previous.get(summary.id);
          return old?.summary?.records === summary.records
            ? {
              ...old,
              summary,
              pending: summary.pending,
              committedAt: summary.committedAt,
              bytes: summary.bytes,
            }
            : fromSummary(summary);
        },
      ),
    );
    refresh(t);
  };
  const refreshSaved = (target: Selection) => {
    resumeDeletes(target);
    selectionLoad?.abort();
    const controller = selectionLoad = new AbortController();
    void refreshSelected(target, controller.signal).catch((cause) => {
      if (!controller.signal.aborted) owner.fail(cause);
    });
  };
  // Resubscribing must reconcile durable pending rows even if the native
  // action had already finished before the socket attached.
  const refreshSelected = async (target: Selection, signal: AbortSignal) => {
    await readIndex(target, signal);
    if (!options.archive || !load(target).some((row) => row.pending)) return;
    const session = await options.session(target);
    signal.throwIfAborted();
    if (!session.revert) await owner.stageEnded(target);
  };
  const sendFailure = (target: Selection, cause: unknown) => {
    const facts = cause instanceof RequestFailure
      ? cause.failure.facts
      : undefined;
    const reason = facts?.reason ??
      "The earlier conversation has not been saved.";
    return failureValue(
      new RequestFailure({
        code: "revert.permanence",
        diagnosticID: randomID(),
        retry: "new-intent",
        facts: {
          actionLabel: options.archive
            ? "Earlier conversation not saved"
            : "Sending makes the revert permanent",
          target,
          reason: options.archive
            ? "Replacement not sent; your draft is still here."
            : reason +
              (reason.includes("The replacement was not sent.")
                ? ""
                : " The replacement was not sent."),
          recovery: options.archive
            ? "Retry, Send anyway, or Cancel."
            : "Save copy, Send anyway, or Cancel.",
          details: facts?.details,
        },
      }),
    );
  };
  const refresh = (t: Selection) => {
    if (!same(selected, t)) return;
    const branches = load(t);
    store.update((s) => {
      s.branches = branches;
      s.deleting = [...deletions.get(draftKey(t))?.keys() ?? []];
      if (!branches.some((b) => b.id === s.opened)) s.opened = undefined;
      if (!branches.some((b) => b.id === s.choice?.branchID)) {
        s.choice = undefined;
      }
    });
  };
  function resumeDeletes(target: Selection): void {
    const custody = options.deleteCustody?.(target);
    const key = draftKey(target);
    if (!deletions.has(key) && custody) {
      const pending = new Map<string, IntentFlight<Deletion>>();
      deletions.set(key, pending);
      try {
        custody.storage.restore((slot, pair) => {
          if (deletions.get(key) !== pending || pending.has(slot)) return false;
          pending.set(slot, pair);
          return true;
        }, () => {
          if (deletions.get(key) !== pending) return;
          try {
            custody.storage.save(pending);
          } catch (cause) {
            owner.fail(cause);
          }
          refresh(target);
          for (const [id, pair] of pending) {
            runDelete(target, id, pending, pair.flight, custody);
          }
        });
      } catch (cause) {
        owner.fail(cause);
      }
    }
    const pending = deletions.get(key);
    if (!pending?.size) return;
    refresh(target);
    for (const [id, pair] of pending) {
      runDelete(target, id, pending, pair.flight, custody);
    }
  }
  function runDelete(
    target: Selection,
    id: string,
    pending: Map<string, IntentFlight<Deletion>>,
    flight: Deletion,
    custody: ReturnType<NonNullable<typeof options.deleteCustody>>,
  ): void {
    if (flight.started) return;
    flight.started = true;
    const key = draftKey(target);
    const remember = () => custody?.storage.save(pending);
    const settle = () => {
      pending.delete(id);
      refresh(target);
      try {
        remember();
      } catch (cause) {
        owner.fail(cause);
      }
    };
    void Promise.resolve().then(() =>
      options.archive!(target).remove(
        id,
        custody && admittedIntent(flight, remember),
      )
    ).then(() => {
      let retired = removed.get(key);
      if (!retired) removed.set(key, retired = new Set());
      retired.add(id);
      archiveRows.set(key, load(target).filter((branch) => branch.id !== id));
      settle();
    }, (cause) => {
      settle();
      const failure = failureValue(cause, {
        actionLabel: "Deleting saved branch",
        target,
      });
      if (failure) options.reportOperation?.(operationFailure(failure));
      if (same(selected, target)) {
        store.update((s) => {
          s.error = failure;
        });
      }
    });
  }
  const save = async (
    t: Selection,
    input: SavedBranch,
    after = false,
    fresh = false,
    operation?: "restore" | "commit",
  ) => {
    if (options.archive) {
      const archive = options.archive(t);
      const old = load(t).find((item) => item.id === input.id);
      if (fresh || !old) return false;
      if (!await archive.summary(input.id)) return false;
      for (const draft of input.drafts) {
        if (!old.drafts.some((value) => sameDraft(value.value, draft.value))) {
          if (
            !await archive.addDraft(
              input.id,
              storedDraft(draft.label, draft.value),
            )
          ) return false;
        }
      }
      if (!input.pending && old.pending) await archive.settle(input.id);
      const summary = await archive.summary(input.id);
      if (!summary) return false;
      retainPublished(t, {
        ...input,
        summary,
        bytes: summary.bytes,
        pending: summary.pending,
        committedAt: summary.committedAt,
      });
      return true;
    }
    const key = prefix(t) + input.id, branch = structuredClone(input);
    // Include the serialized measurement field itself in the final exact count.
    let raw = encode(branch);
    do {
      branch.bytes = 2 * (key.length + raw.length);
      raw = encode(branch);
    } while (branch.bytes !== 2 * (key.length + raw.length));
    try {
      if (!options.storage) {
        throw new Error("Browser persistence is unavailable");
      }
      // Explicit deletion retires the archive lifetime. A late attachment read
      // or native settlement may not recreate that deleted copy.
      if (!fresh && options.storage.getItem(key) === null) {
        refresh(t);
        return false;
      }
      options.storage.setItem(key, raw);
    } catch (cause) {
      if (after) {
        throw fail(
          t,
          "The earlier conversation is saved, but its latest status could not be saved. The native action already ran.",
          "Check storage access and free space, then reopen this session.",
          "Updating the earlier conversation",
        );
      }
      const quota = !!cause && typeof cause === "object" && "name" in cause &&
        cause.name === "QuotaExceededError";
      const outcome = operation === "restore"
        ? " The conversation was restored."
        : "";
      throw fail(
        t,
        quota
          ? `The earlier conversation couldn't be saved: storage is full.${outcome}`
          : `The earlier conversation couldn't be saved: storage is unavailable.${outcome}`,
        quota
          ? "Free space, then Retry, or Keep without a saved copy."
          : "Check storage access, then Retry, or Keep without a saved copy.",
        "Saving the earlier conversation",
        `Browser localStorage ${
          quota ? "is full" : "is unavailable"
        }. The earlier conversation and draft require ${branch.bytes.toLocaleString()} bytes (UTF-16, including the key).${
          quota
            ? " The quota is about 5 MB per origin. If this earlier conversation alone exceeds it, it cannot fit here."
            : ""
        } Older saved conversations were not removed.`,
      );
    }
    clearFailure(t);
    if (same(selected, t)) {
      store.update((s) => {
        s.error = undefined;
      });
    }
    refresh(t);
    return true;
  };
  const retain = (branch: SavedBranch, label: string, value: Draft) => {
    if (!branch.drafts.some((d) => sameDraft(d.value, value))) {
      branch.drafts.push({ label, value: cloneDraft(value) });
    }
  };
  const capture = async (
    t: Selection,
    boundary: string,
    signal: AbortSignal,
    drafts: CaptureDrafts,
    record: RevertInfo,
    restoring: boolean,
    stage?: string,
  ) => {
    signal.throwIfAborted();
    if (!supportsHistory(t)) return;
    const before = drafts.atRevert;
    if (same(selected, t)) {
      store.update((s) => {
        s.pending = true;
        s.error = undefined;
      });
    }
    try {
      const archive = options.archive?.(t);
      if (archive) {
        // After reload a manifest carries no body. Resolve only the pending
        // copy for the exact stage, not the past copies in the menu.
        if (!restoring) {
          await readIndex(t, signal);
          for (const row of load(t)) {
            if (!row.pending || row.boundary !== boundary) continue;
            const candidate = await loadedBranch(t, row, signal);
            if (!savedBranchMatches(candidate, record)) continue;
            signal.throwIfAborted();
            retainPublished(t, candidate);
            clearRecovery(t);
            return;
          }
        }
        const variants: StoredDraft[] = [];
        const choices: [string, Draft][] = [[
          branchDraftLabels.beforeRevert,
          drafts.original,
        ], [branchDraftLabels.atRevert, before]];
        if (drafts.restored) {
          choices.push([
            branchDraftLabels.beforeRestore,
            drafts.restored.current,
          ]);
        }
        for (const [label, draft] of choices) {
          if (variants.some((previous) => sameDraft(previous.value, draft))) {
            continue;
          }
          const parts = await options.attachments(
            draft.chips.map((chip) => chip.part),
            t.sidecarId,
          );
          variants.push(
            storedDraft(label, {
              ...draft,
              chips: draft.chips.map((chip, i) => ({
                ...chip,
                part: parts[i],
              })),
            }),
          );
        }
        const summary = await archive.capture(
          t.sessionID,
          randomID(),
          boundary,
          Date.now(),
          variants,
          signal,
          restoring ? record.messageIDs : undefined,
          stage,
        );
        const view = fromSummary(summary);
        view.capturedIDs = [...record.messageIDs];
        view.drafts = variants.map(({ label, value, defaultVariant }) => ({
          label,
          value: defaultVariant ? { ...value, variant: undefined } : value,
        }));
        retainPublished(t, view);
        clearRecovery(t);
        if (
          restoring && drafts.restored?.edited && same(selected, t) &&
          !sameDraft(options.drafts.current(draftKey(t)), drafts.original)
        ) {
          store.update((s) => {
            s.choice = {
              branchID: summary.id,
              label: branchDraftLabels.savedDraft,
              draft: cloneDraft(drafts.original),
            };
          });
        }
        return;
      }
      if (!options.storage) {
        throw fail(
          t,
          restoring
            ? "The earlier conversation couldn't be saved: storage is unavailable. The conversation was restored."
            : "The earlier conversation couldn't be saved: storage is unavailable.",
          "Check storage access, then Retry, or Keep without a saved copy.",
          "Saving the earlier conversation",
          "Browser localStorage is unavailable. The earlier conversation and draft were not saved. Older saved conversations were not removed.",
        );
      }
      // Session acquisition can yield to reuse or native settlement. Never use
      // a pre-await archive snapshot to decide or overwrite pending ownership.
      const session = load(t).some((b) => b.pending)
        ? await options.session(t)
        : undefined;
      signal.throwIfAborted();
      const existing = load(t);
      const pending = existing.find((b) => b.pending);
      if (
        pending && session?.revert &&
        savedBranchMatches(pending, record)
      ) return;
      for (const previous of existing.filter((b) => b.pending)) {
        previous.pending = false;
        await save(t, previous);
      }
      let initial: MessagePage | undefined;
      const messages: Message[] = [],
        prompts: SavedBranch["prompts"] = [],
        turns: MessagePage["turns"] = {};
      const parallel = async <T>(
        values: T[],
        run: (value: T) => Promise<void>,
      ) => {
        let next = 0;
        const capacity = Math.max(1, options.concurrency?.(t) ?? 1);
        await Promise.all(
          Array.from(
            { length: Math.min(values.length, capacity) },
            async () => {
              while (next < values.length) {
                signal.throwIfAborted();
                const value = values[next++];
                await run(value);
                signal.throwIfAborted();
              }
            },
          ),
        );
      };
      const enrich = async (page: MessagePage) => {
        const references = new Map<string, { source?: NativeSource }[]>();
        for (const message of page.items) {
          const holders: { source?: NativeSource }[] = [message];
          for (const part of message.parts) {
            if ("source" in part) holders.push(part);
            if (part.kind !== "tool") continue;
            const calls = [part.call];
            while (calls.length) {
              const call = calls.pop()!;
              holders.push(call);
              calls.push(...call.children ?? []);
            }
          }
          for (const holder of holders) {
            const source = holder.source;
            if (!source?.ref) continue;
            const group = references.get(source.ref) ?? [];
            group.push(holder);
            references.set(source.ref, group);
          }
        }
        await parallel([...references], async ([ref, holders]) => {
          const view = await options.source(t, ref, signal);
          signal.throwIfAborted();
          for (const holder of holders) {
            const { ref: _ref, ...saved } = holder.source!;
            holder.source = { ...saved, ...view };
          }
        });
        const entries: SavedBranch["prompts"] = [];
        await parallel(page.items.filter(isRealPrompt), async (message) => {
          const entry = await options.prompt(t, message.id, signal);
          signal.throwIfAborted();
          if (!entry) {
            throw new Error("An original prompt is no longer available");
          }
          entry.parts = await options.attachments(entry.parts, t.sidecarId);
          signal.throwIfAborted();
          entries.push({ messageID: message.id, entry });
        });
        return entries;
      };
      const backoff = async (attempt: number) => {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
          }, Math.min(1000, 100 * 2 ** attempt));
          signal.addEventListener("abort", stop, { once: true });
        });
      };
      let refreshCapture: (() => Promise<void>) | undefined;
      {
        const rows = new Map<string, Message>(),
          entries = new Map<string, HistoryEntry>(),
          revisions: Record<string, number> = {};
        const check = (page: MessagePage, ids: string[]) => {
          initial ??= page;
          if (
            page.clock.epoch !== initial.clock.epoch ||
            page.session.revert?.boundaryID !==
              initial.session.revert?.boundaryID ||
            (page.session.revert &&
              page.session.revert.boundaryID !== record.boundaryID) ||
            !page.revisions || ids.some((id) =>
              !Number.isSafeInteger(page.revisions![id]) ||
              page.revisions![id] < 0
            )
          ) {
            throw new Error("The staged archive epoch changed");
          }
        };
        const batches = function* (ids: string[]) {
          for (let at = 0; at < ids.length; at += MESSAGE_PAGE_SIZE) {
            yield ids.slice(at, at + MESSAGE_PAGE_SIZE);
          }
        };
        const acquire = async (ids: string[]) => {
          for (const batch of batches(ids)) {
            let attempt = 0;
            while (true) {
              try {
                const page = await options.page(t, undefined, signal, {
                  messageIDs: batch,
                });
                signal.throwIfAborted();
                check(page, batch);
                if (
                  page.items.length !== batch.length ||
                  batch.some((id) =>
                    !page.items.some((m) => m.id === id)
                  )
                ) throw new Error("A reverted record is no longer available");
                const prompts = await enrich(page);
                for (const item of page.items) rows.set(item.id, item);
                for (const id of batch) {
                  delete revisions[id];
                  entries.delete(id);
                  revisions[id] = page.revisions![id];
                }
                for (const item of prompts) {
                  entries.set(item.messageID, item.entry);
                }
                Object.assign(turns, page.turns);
                break;
              } catch (cause) {
                signal.throwIfAborted();
                if (attempt >= 3) throw cause;
                await backoff(attempt++);
              }
            }
          }
        };
        const validate = async () => {
          let attempt = 0;
          while (true) {
            try {
              const page = await options.page(t, undefined, signal, {
                messageIDs: record.messageIDs,
                validate: true,
              });
              signal.throwIfAborted();
              check(page, record.messageIDs);
              return record.messageIDs.filter((id) =>
                page.revisions![id] !== revisions[id]
              );
            } catch (cause) {
              signal.throwIfAborted();
              if (attempt >= 3) throw cause;
              await backoff(attempt++);
            }
          }
        };
        await acquire(record.messageIDs);
        refreshCapture = async () => {
          let attempt = 0;
          while (true) {
            const changed = await validate();
            if (!changed.length) break;
            if (attempt >= 3) {
              throw new Error("Reverted records are still changing");
            }
            await backoff(attempt++);
            await acquire(changed);
          }
          messages.length = 0;
          prompts.length = 0;
          for (const id of record.messageIDs) {
            messages.push(rows.get(id)!);
            const entry = entries.get(id);
            if (entry) prompts.push({ messageID: id, entry });
          }
        };
        await refreshCapture();
      }
      // Resolve history-backed draft chips too; no source-only attachment survives deletion.
      const materialize = async (draft: Draft) => {
        const parts = await options.attachments(
          draft.chips.map((c) => c.part),
          t.sidecarId,
        );
        return {
          ...draft,
          chips: draft.chips.map((c, i) => ({ ...c, part: parts[i] })),
        };
      };
      const original = drafts.original;
      const branch: SavedBranch = {
        id: randomID(),
        boundary,
        created: Date.now(),
        session: initial!.session,
        messages,
        turns,
        prompts,
        drafts: [],
        pending: !restoring,
        bytes: 0,
      };
      retain(
        branch,
        branchDraftLabels.beforeRevert,
        await materialize(original),
      );
      retain(branch, branchDraftLabels.atRevert, await materialize(before));
      if (drafts.restored) {
        retain(
          branch,
          branchDraftLabels.beforeRestore,
          await materialize(drafts.restored.current),
        );
      }
      await refreshCapture?.();
      signal.throwIfAborted();
      await save(t, branch, false, true, restoring ? "restore" : undefined);
      clearRecovery(t);
      if (
        restoring && drafts.restored?.edited && same(selected, t) &&
        !sameDraft(options.drafts.current(draftKey(t)), branch.drafts[0].value)
      ) {
        store.update((s) => {
          s.choice = {
            branchID: branch.id,
            label: branchDraftLabels.savedDraft,
            draft: cloneDraft(branch.drafts[0].value),
          };
        });
      }
    } finally {
      if (
        same(selected, t) &&
        captures.get(draftKey(t))?.controller.signal === signal
      ) {
        store.update((s) => {
          s.pending = false;
        });
      }
    }
  };
  const prepare = (
    t: Selection,
    boundary: string,
    record: RevertInfo,
    retained?: CaptureDrafts,
    restoring = false,
  ): Promise<void> => {
    // Typed callers cannot omit the record; untyped view data is still checked.
    if (
      !record || record.boundaryID !== boundary || !record.messageIDs.length ||
      !record.messageIDs.includes(boundary) ||
      new Set(record.messageIDs).size !== record.messageIDs.length
    ) {
      return Promise.reject(
        fail(
          t,
          "The earlier conversation has no valid revert identity record. No saved copy was acquired.",
          "Reopen the staged revert before retrying the copy.",
        ),
      );
    }
    // Framework views may pass proxies, as with captured drafts. Own the JSON
    // record rather than retaining view state or asking structuredClone for it.
    record = parseJson(JSON.stringify(record)) as RevertInfo;
    const key = draftKey(t), current = captures.get(key);
    if (sends.has(key) && sends.get(key)!.record.boundaryID !== boundary) {
      cancelSend(t);
    }
    const sameScope = current?.boundary === boundary &&
      JSON.stringify(current.record.messageIDs) ===
        JSON.stringify(record.messageIDs);
    // Restore retires a stage even if another client restages the same IDs.
    // The new stage needs its own witness and a pending archive, not the
    // previous stage's post-Restore capture. Keep the promised draft in it.
    if (sameScope && current.restoring === restoring) return current.promise;
    current?.controller.abort();
    const controller = new AbortController();
    const atRevert = cloneDraft(options.drafts.current(key));
    const drafts = retained ??
      {
        atRevert,
        original: options.drafts.reverts.get(key)?.before ?? atRevert,
        restored: sameScope ? current.drafts.restored : undefined,
      };
    records.set(key, { record, drafts, restoring });
    const captureRecord = record;
    const latest = options.current?.(t);
    const stage = !restoring && latest?.revert?.boundaryID === boundary
      ? promptBranchBoundary(latest) ?? undefined
      : undefined;
    const promise = Promise.resolve().then(() =>
      capture(
        t,
        boundary,
        controller.signal,
        drafts,
        captureRecord,
        restoring,
        stage,
      )
    ).catch((cause) => {
      if (controller.signal.aborted) return;
      const error = !options.archive && cause instanceof RequestFailure
        ? cause
        : fail(
          t,
          restoring
            ? "The earlier conversation couldn't be saved. The conversation was restored."
            : "The earlier conversation couldn't be saved.",
          "Check the connection to the server, then Retry, or Keep without a saved copy.",
          "Saving the earlier conversation",
          options.archive
            ? "The server did not confirm a durable copy. Older saved conversations were not removed."
            : undefined,
        );
      recoveries.set(key, {
        boundaryID: boundary,
        restored: restoring,
      });
      publishRecovery(t);
      publishFailure(t, error);
      throw error;
    }).finally(() => {
      // A failed page worker retires its siblings before another capture can
      // acquire this target. Late results still check this same lifetime.
      controller.abort();
      if (captures.get(key)?.controller === controller) captures.delete(key);
    });
    captures.set(key, {
      controller,
      promise,
      boundary,
      drafts,
      record,
      restoring,
    });
    return promise;
  };
  const reuse = async (id: string, value: Draft, label: string) => {
    label = branchDraftLabel(label);
    const t = selected;
    if (!t) return;
    const row = load(t).find((b) => b.id === id);
    if (!row) return;
    const branch = structuredClone(await loadedBranch(t, row));
    if (!same(selected, t)) return;
    const current = options.drafts.current(draftKey(t));
    retain(branch, branchDraftLabels.keptComposer, current);
    retain(branch, label, value);
    if (!await save(t, branch)) return; // Neither quota nor deletion can displace a draft.
    if (!same(selected, t)) return;
    if (occupied(current) && !sameDraft(current, value)) {
      store.update((s) => {
        s.choice = { branchID: id, label, draft: cloneDraft(value) };
      });
      return;
    }
    options.drafts.writer(draftKey(t))(cloneDraft(value));
  };
  function outboxScope(t: Selection): OutboxPrompt["branchScope"] {
    let profile: string | undefined;
    try {
      profile = options.archive?.(t).profileID?.();
    } catch {
      // The server can admit input without this optional scope. A staged
      // revert cannot be preserved without it, so forwarding requires consent.
      return;
    }
    if (!profile) return;
    const boundaryID = options.current?.(t)?.revert?.boundaryID;
    return { profile, ...(boundaryID ? { boundaryID } : {}) };
  }
  const owner: BranchHistory = {
    state: store.state,
    viewingLive: () => !store.state.opened && !store.state.opening,
    ownsFailure: (cause) =>
      cause instanceof RequestFailure &&
      [...failures.values()].includes(cause),
    refreshSaved,
    async hydrateRollback(target, id) {
      const row = load(target).find((branch) => branch.id === id);
      if (!row?.summary || row.materialized || !same(selected, target)) return;
      const controller = selectionLoad;
      const branch = await loadedBranch(target, row, controller?.signal);
      if (controller?.signal.aborted || !same(selected, target)) return;
      if (load(target).find((current) => current.id === id) !== row) return;
      retainPublished(target, branch);
    },
    heldChoices: () =>
      [...sends.values()].flatMap(({ target, choice, id }) =>
        choice.error ? [{ target, id, feedback: choice.error }] : []
      ),
    preservationWarning: () => {
      const target = store.state.target;
      return target && !supportsHistory(target)
        ? "This branch can't be kept after you send (this server doesn't provide prompt history)."
        : undefined;
    },
    subscribe: (listener) => store.subscribe(listener),
    finished(t) {
      try {
        const branches = same(selected, t) ? store.state.branches : load(t);
        return branches.filter((branch) => !branch.pending);
      } catch {
        return []; // The owner already reported the storage failure.
      }
    },
    select(target) {
      if (target && same(selected, target)) return;
      selectionLoad?.abort();
      opening?.abort();
      selected = target && { ...target };
      store.update((s) => {
        s.target = selected;
        s.opening = undefined;
        s.opened = undefined;
        s.choice = undefined;
        s.permanence = target ? sends.get(draftKey(target))?.choice : undefined;
        s.recovery = target ? recoveries.get(draftKey(target)) : undefined;
        s.error = target && failures.has(draftKey(target))
          ? failureValue(failures.get(draftKey(target))!)
          : undefined;
        s.pending = !!target && captures.has(draftKey(target));
        s.branches = [];
      });
      if (target) {
        try {
          refresh(target);
        } catch { /* Already presented by fail. */ }
        if (options.archive) refreshSaved(target);
      }
    },
    prepare,
    outboxScope,
    async beforeCommit(
      t,
      label: string = branchDraftLabels.beforeSending,
      permit,
      draft,
    ) {
      if (permit) {
        const record = (await options.session(t)).revert;
        if (!matchesPermit(t, permit, record)) {
          throw new DOMException(
            "The staged revert changed before Send",
            "AbortError",
          );
        }
        if (
          record && !permit.discard &&
          !(await Promise.all(
            load(t).filter((branch) => savedBranchMatches(branch, record)).map(
              async (branch) =>
                !options.archive ||
                !!await options.archive(t).summary(branch.id),
            ),
          )).some(Boolean)
        ) {
          throw fail(
            t,
            "The saved copy was removed before Send. The replacement was not sent.",
            "Retry Send to save a copy or explicitly choose Send anyway.",
          );
        }
        return;
      }
      if (!supportsHistory(t)) return;
      await captures.get(draftKey(t))?.promise;
      const session = await options.session(t);
      if (!session.revert) return;
      let branch = load(t).find((b) => savedBranchMatches(b, session.revert!));
      // A reload can retire the in-memory capture, never the native staged tail.
      if (!branch) {
        await prepare(t, session.revert.boundaryID, session.revert);
        branch = load(t).find((b) => savedBranchMatches(b, session.revert!));
      }
      if (!branch) {
        throw fail(
          t,
          "The earlier conversation has not been saved. The replacement was not sent.",
          "Use Restore conversation first, then revert again to save it.",
        );
      }
      const value = cloneDraft(draft ?? options.drafts.current(draftKey(t)));
      const parts = await options.attachments(
        value.chips.map((c) => c.part),
        t.sidecarId,
      );
      value.chips = value.chips.map((c, i) => ({ ...c, part: parts[i] }));
      const found = load(t).find((b) => b.id === branch!.id);
      const current = found && structuredClone(found);
      if (current) retain(current, label, value);
      if (!current || !await save(t, current, false, false, "commit")) {
        throw fail(
          t,
          "The saved earlier conversation was deleted while preparing the replacement. The replacement was not sent.",
          "Retry Send to save the retained conversation again, or restore the conversation.",
        );
      }
    },
    async beforeSend(t, captured) {
      const target = { ...t },
        draft = cloneDraft(captured ?? options.drafts.current(draftKey(t))),
        record = (options.current?.(t) ?? await options.session(t)).revert;
      const permit: BranchSendPermit = {
        target,
        record: record &&
          { boundaryID: record.boundaryID, messageIDs: [...record.messageIDs] },
      };
      if (!record) return permit;
      if (sends.has(draftKey(t))) {
        throw new DOMException("A Send choice is already open", "AbortError");
      }
      try {
        if (!supportsHistory(t)) {
          throw new Error("This server does not provide prompt history");
        }
        await owner.beforeCommit(t, undefined, undefined, draft);
        if (!matchesPermit(t, permit, (await options.session(t)).revert)) {
          throw new DOMException("The staged revert changed", "AbortError");
        }
        return permit;
      } catch (cause) {
        if (!matchesPermit(t, permit, (await options.session(t)).revert)) {
          throw new DOMException("The staged revert changed", "AbortError");
        }
        if (sends.has(draftKey(t))) {
          throw new DOMException("A Send choice is already open", "AbortError");
        }
        const wait = Promise.withResolvers<BranchSendPermit>();
        const choice = {
          boundaryID: record.boundaryID,
          saving: false,
          error: sendFailure(target, cause),
          causeID: cause instanceof RequestFailure
            ? cause.failure.diagnosticID
            : undefined,
        };
        sends.set(draftKey(t), {
          id: randomID(),
          target,
          record,
          draft,
          choice,
          wait,
        });
        retireFailureReport(t);
        publishSend(t);
        return await wait.promise;
      }
    },
    async saveCopy(target) {
      const pending = currentSend(target);
      if (!pending || pending.choice.saving) return;
      pending.choice = { ...pending.choice, saving: true };
      publishSend(pending.target);
      try {
        if (!supportsHistory(pending.target)) {
          throw new Error("This server does not provide prompt history");
        }
        await owner.beforeCommit(
          pending.target,
          undefined,
          undefined,
          pending.draft,
        );
        await allowSend(pending, false);
      } catch (cause) {
        if (ownsSend(pending)) {
          pending.choice = {
            ...pending.choice,
            error: sendFailure(pending.target, cause),
            causeID: cause instanceof RequestFailure
              ? cause.failure.diagnosticID
              : undefined,
          };
        }
      } finally {
        if (ownsSend(pending)) {
          pending.choice = { ...pending.choice, saving: false };
          publishSend(pending.target);
        }
      }
    },
    async retryCopy() {
      const t = selected && { ...selected };
      const retained = t && records.get(draftKey(t));
      if (!t || !retained) return;
      await prepare(
        t,
        retained.record.boundaryID,
        retained.record,
        retained.drafts,
        retained.restoring,
      );
    },
    keepWithoutCopy() {
      if (!selected) return;
      clearFailure(selected);
      clearRecovery(selected);
      store.update((s) => {
        s.error = undefined;
      });
    },
    async sendAnyway(target) {
      const pending = currentSend(target);
      if (pending) await allowSend(pending, true);
    },
    cancelSend,
    async stageEnded(t) {
      try {
        for (const branch of load(t)) {
          if (!branch.pending) continue;
          await save(t, { ...branch, pending: false }, true);
        }
      } catch { /* Storage failures are published by the archive owner. */ }
    },
    async committed(t, boundaryID, at) {
      if (sends.get(draftKey(t))?.record.boundaryID === boundaryID) {
        cancelSend(t);
      }
      try {
        const branch = load(t).find((b) => b.boundary === boundaryID);
        if (
          !branch || isReplaced(branch) ||
          (branch.session.revertCommitted?.at ?? -Infinity) >= at
        ) return;
        await save(t, { ...branch, pending: false, committedAt: at }, true);
      } catch {
        /* A native fact cannot roll back the user's admitted action. */
      }
    },
    async restored(t) {
      cancelSend(t);
      if (!supportsHistory(t)) return;
      const previous = captures.get(draftKey(t));
      const retained = records.get(draftKey(t));
      previous?.controller.abort();
      captures.delete(draftKey(t));
      clearFailure(t);
      clearRecovery(t);
      if (same(selected, t)) {
        store.update((s) => {
          s.pending = false;
          s.error = undefined;
        });
      }
      // Bookkeeping after native dispatch must never make an admitted send look
      // unsent. The complete pre-action archive already remains durable.
      try {
        const found = load(t).find((b) => b.pending);
        const branch = found && structuredClone(found);
        if (!branch) {
          const transaction = options.drafts.reverts.get(draftKey(t));
          const record = retained?.record;
          if (record) {
            const current = cloneDraft(options.drafts.current(draftKey(t)));
            const drafts = retained.drafts;
            // Restore retires the old stage, not the promised draft/archive copy.
            // Reacquire restored history under a fresh clock without blocking it.
            void prepare(t, record.boundaryID, record, {
              ...drafts,
              restored: {
                current,
                edited: transaction?.edited ??
                  !sameDraft(current, drafts.original),
              },
            }, true).catch(() => {});
          }
          return;
        }
        retain(
          branch,
          branchDraftLabels.beforeRestore,
          options.drafts.current(draftKey(t)),
        );
        branch.pending = false;
        if (!await save(t, branch, true)) return;
        const transaction = options.drafts.reverts.get(draftKey(t));
        const original = branch.drafts[0]?.value;
        if (
          transaction?.edited && original && same(selected, t) &&
          !sameDraft(options.drafts.current(draftKey(t)), original)
        ) {
          store.update((s) => {
            s.choice = {
              branchID: branch.id,
              label: branchDraftLabels.savedDraft,
              draft: cloneDraft(original),
            };
          });
        }
      } catch {
        fail(
          t,
          "The earlier conversation is saved, but its latest status could not be confirmed. The native action already ran.",
          "Check the connection and storage access, then reopen this session.",
          "Updating the earlier conversation",
        );
      }
    },
    open(id) {
      opening?.abort();
      const target = selected;
      if (id && target && options.archive) {
        const row = load(target).find((branch) => branch.id === id);
        if (!row) return;
        const controller = opening = new AbortController();
        store.update((s) => {
          s.opening = id;
        });
        void loadedBranch(target, row, controller.signal).then((branch) => {
          if (controller.signal.aborted || !same(selected, target)) return;
          retainPublished(target, branch);
          store.update((s) => {
            s.opened = id;
            s.opening = undefined;
            s.choice = undefined;
          });
        }).catch((cause) => {
          if (controller.signal.aborted) return;
          store.update((s) => {
            s.opening = undefined;
          });
          owner.fail(cause);
        });
        return;
      }
      store.update((s) => {
        s.opening = undefined;
        s.opened = id;
        s.choice = undefined;
        s.error = undefined;
      });
    },
    reuse(id, draft, label) {
      return reuse(id, draft, label).catch(owner.fail);
    },
    fail(cause) {
      if (owner.ownsFailure(cause)) return;
      const error = failureValue(cause, {
        actionLabel: "Using a saved earlier conversation",
        target: selected &&
          { sidecarId: selected.sidecarId, sessionID: selected.sessionID },
      });
      if (error) options.reportOperation?.(operationFailure(error));
      store.update((s) => {
        s.error = error;
      });
    },
    dismissError(diagnosticID) {
      const error = store.state.error;
      if (!selected || !error || error.diagnosticID !== diagnosticID) return;
      clearFailure(selected);
      store.update((s) => {
        s.error = undefined;
      });
    },
    async choose(saved) {
      const t = selected, choice = store.state.choice;
      if (!t || !choice) return;
      if (saved) {
        const found = load(t).find((b) => b.id === choice.branchID);
        const branch = found && structuredClone(found);
        if (!branch) return;
        retain(
          branch,
          branchDraftLabels.keptComposer,
          options.drafts.current(draftKey(t)),
        );
        if (!await save(t, branch) || !same(selected, t)) return;
        options.drafts.writer(draftKey(t))(cloneDraft(choice.draft));
      }
      store.update((s) => {
        s.choice = undefined;
      });
    },
    delete(id) {
      if (!selected) return;
      const target = selected;
      if (options.archive) {
        resumeDeletes(target);
        const key = draftKey(target);
        let pending = deletions.get(key);
        if (!pending) deletions.set(key, pending = new Map());
        if (pending.has(id) || removed.get(key)?.has(id)) return;
        const custody = options.deleteCustody?.(target);
        const flight = {
          value: id,
          intent: custody?.intent() ?? { clientID: "", key: randomID() },
        };
        try {
          publishIntent(pending, [[id, flight]], {
            admit: (_id, choice) => choice,
            remember: () => custody?.storage.save(pending),
            publish: () => refresh(target),
            pump: () => runDelete(target, id, pending, flight, custody),
          });
        } catch (cause) {
          pending.delete(id);
          refresh(target);
          owner.fail(cause);
        }
        return;
      }
      try {
        if (!options.storage) {
          throw new Error("Browser persistence is unavailable");
        }
        options.storage.removeItem(prefix(selected) + id);
      } catch {
        throw fail(
          selected,
          "The saved earlier conversation was not deleted: storage is unavailable.",
          "Check storage access, then retry Delete.",
          "Deleting the saved earlier conversation",
          "Browser localStorage is unavailable. No stored data was changed.",
        );
      }
      store.update((s) => {
        if (s.choice?.branchID === id) s.choice = undefined;
      });
      refresh(selected);
    },
  };
  return owner;
}

/** Keeps the exact captured text, rather than manufacturing attachment tokens. */
export function savedPromptDraft(entry: HistoryEntry): Draft {
  const value = historyDraft(entry);
  value.input = entry.input;
  value.chips = value.chips.map((chip) => {
    if (chip.start === undefined || chip.end! <= entry.input.length) {
      return chip;
    }
    const { start: _start, end: _end, ...independent } = chip;
    return independent;
  });
  return value;
}

/** Production composition stays in the client; shell bindings inject owners,
 * never acquire transcript bodies or select RPC operations themselves. */
export function connectBranchHistory(options: {
  storage:
    | Pick<
      Storage,
      "getItem" | "setItem" | "removeItem" | "key" | "length"
    >
    | null;
  api: URL;
  resources: ServerResources;
  transcripts: TranscriptsOwner;
  drafts: Drafts;
  attachments(parts: PromptPart[], sidecarId: string): Promise<PromptPart[]>;
  factory?: StateFactory;
  reportOperation?: OperationReportPort;
}): BranchHistory {
  const { resources, transcripts } = options;
  const rpc = (target: Selection) =>
    resources.sidecars.connection(target.sidecarId).rpc;
  const repository = createSavedBranchRepository(options.storage);
  const journals = new Map<
    string,
    ReturnType<typeof intentWriteThrough<string>>
  >();
  const serverURL = (target: Selection) =>
    new URL(
      resources.server(target.sidecarId)?.baseUrl || options.api.href,
      options.api,
    ).href;
  const owner = createBranchHistory({
    storage: null,
    archive: (target) => repository(serverURL(target), rpc(target)),
    deleteCustody(target) {
      const connection = resources.sidecars.connection(target.sidecarId);
      if (!options.storage || !connection.principal) return;
      const key = JSON.stringify([
        serverURL(target),
        target.sessionID,
        connection.requests.clientID,
        connection.principal,
      ]);
      let storage = journals.get(key);
      if (!storage) {
        storage = intentWriteThrough({
          storage: options.storage,
          scope: [serverURL(target), "saved-copy-delete", target.sessionID],
          clientID: connection.requests.clientID,
          principal: connection.principal,
          check: connection.requests,
          identify: () => ({
            method: "savedBranches.delete",
            sessionID: target.sessionID,
          }),
          decode(value): string {
            if (typeof value !== "string" || !value) {
              throw new TypeError("Invalid saved copy intent");
            }
            return value;
          },
        });
        journals.set(key, storage);
      }
      return { intent: () => connection.rpc.intent(), storage };
    },
    drafts: options.drafts,
    attachments: options.attachments,
    factory: options.factory,
    reportOperation: options.reportOperation,
    supportsHistory: (target) =>
      resources.declares(target.sidecarId, "savedBranches"),
    server: serverURL,
    title: (target) =>
      resources.entry(target.sidecarId, target.sessionID)?.title,
    feedback: (target) => rpc(target).feedback(target.sessionID),
    page: (target, before, signal, scope) =>
      transcripts.snapshotPage(target, before, signal, scope),
    concurrency: (target) =>
      resources.sidecars.connection(target.sidecarId).messages?.concurrency ??
        1,
    prompt: (target, messageID, signal) =>
      rpc(target).call("history.prompt", {
        sessionID: target.sessionID,
        messageID,
      }, { signal }),
    source: (target, ref, signal) =>
      rpc(target).call("source.get", { sessionID: target.sessionID, ref }, {
        signal,
      }),
    session: (target) =>
      rpc(target).call("session.get", {
        sessionID: target.sessionID,
        purpose: "send",
      }),
    current: (target) => {
      const state = transcripts.get(target)?.state;
      return state?.info && state.continuity === "ready" && !state.loading &&
          resources.sidecars.connection(target.sidecarId).connected
        ? { ...state.info, revert: state.content.revert ?? undefined }
        : undefined;
    },
  });
  const imports = new Set<string>();
  const importedGeneration = new Map<string, number>();
  const reconcileConnections = () => {
    for (const { id } of resources.sidecars.state.list) {
      const connectionVersion = resources.connectionKey(id);
      if (
        !resources.connected(id) || connectionVersion === undefined ||
        !resources.declares(id, "savedBranches") ||
        importedGeneration.get(id) === connectionVersion
      ) continue;
      const target = { sidecarId: id, sessionID: "" };
      const server = serverURL(target);
      if (imports.has(server)) continue;
      importedGeneration.set(id, connectionVersion);
      const current = owner.state.target;
      if (current?.sidecarId === id) owner.refreshSaved(current);
      imports.add(server);
      void repository(server, rpc(target)).importLegacy(decode, owner.fail)
        .finally(() => {
          imports.delete(server);
          const selected = owner.state.target;
          if (selected?.sidecarId === id) owner.refreshSaved(selected);
          reconcileConnections();
        }).catch(owner.fail);
    }
  };
  resources.sidecars.subscribe(reconcileConnections);
  reconcileConnections();
  return owner;
}
