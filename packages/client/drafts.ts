// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ModelRef,
  type OutboxPrompt,
  type PromptPart,
  randomID,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { createDraftReverts, type DraftReverts } from "./draft-revert.ts";
import type { SendOutcome } from "./send-outcome.ts";
import type { ClientIntent } from "./requests.ts";
import {
  type DraftAttachmentDB,
  draftAttachmentDB,
  draftAttachmentKey,
} from "./draft-attachment-db.ts";
import type { ReloadFile, ReloadFiles } from "./reload.ts";
import { failureValue } from "./failure-features.ts";
import { RequestFailure } from "./failures.ts";
import { sessionKey } from "./index.ts";
import { recalledChip } from "./draft-content.ts";
import {
  appendPrompt,
  createPromptRecords,
  type LocalPromptRecord,
  promptPartition,
  type PromptRecord,
  promptRecordInputs,
} from "./prompt-record.ts";

/** Keyed custody for a pending choice; unlike draft files, the intent retires it. */
export interface PendingChoiceBytes {
  store(key: string, part: string, bytes: string): Promise<void>;
  read(key: string, part: string): Promise<string | undefined>;
  drop(key: string, part: string): Promise<void>;
}

// This reserved partition is never swept by Drafts' tab-file reconciliation.
const choiceBytes = draftAttachmentDB("project-setting-choices");

export function pendingChoiceBytes(
  db: Pick<DraftAttachmentDB, "put" | "get" | "remove"> = choiceBytes,
): PendingChoiceBytes {
  return { store: db.put, read: db.get, drop: db.remove };
}

export interface DraftSendCapture {
  readonly draft: Draft;
  accept?(): void;
  readonly activation?: string;
  readonly promptID?: string;
  recovery?(messageID: string): DraftRecovery | undefined;
  take(
    messageID: string,
    check: () => void,
    intent?: ClientIntent,
  ): ((outcome: SendOutcome) => boolean | void) | undefined;
}

export interface DraftRecovery {
  readonly id: string;
  readonly kind: "uncertain" | "recoverable";
  readonly cause?:
    | "withdrawn"
    | "stop-unconfirmed"
    | "deleted-close"
    | "not-sent"
    | "orphan"
    | "load-reconciliation";
  readonly source?: string;
  put?(destination: string): boolean;
  readonly draft: Draft;
  run(): void;
  discard(): void;
}

type RecoveryOffer = Pick<DraftRecovery, "kind" | "cause">;
type SavedCapture = {
  source?: string;
  /** Discard can release custody while native observation is still pending. */
  draft?: Draft;
  intent?: ClientIntent;
  vacancy?: number;
  waiting: boolean;
  offer?: RecoveryOffer;
};
type Capture = {
  saved: SavedCapture;
  recovery?: DraftRecovery;
  check?: () => void;
  reading?: object;
};
type DraftOwner = {
  draft: Draft;
  revision: number;
  captures: Map<string, Capture>;
  writer: object;
  reading?: object;
};

export interface Chip {
  id: string;
  label: string;
  /** Paired coordinates for an inline token; absent for independent attachments. */
  start?: number;
  end?: number;
  part: PromptPart;
  /** Stable identity when this upload was copied from task image history. */
  imageSourceKey?: string;
  pending?: boolean;
  error?: import("./failure-features.ts").FailureValue;
  validation?: "upload-size";
}
export interface Draft {
  input: string;
  chips: Chip[];
  mode: "normal" | "shell";
  agent?: string;
  model?: ModelRef;
  /** Missing means inherit; an own undefined value means explicitly Default. */
  variant?: string;
  editor?: { text: string; chipID?: string };
}
export type DraftChange = Draft | ((current: Draft) => Draft);
/** Compare the editor's buffer to the one record it would replace. */
export function draftEditorDirty(
  draft: Pick<Draft, "editor" | "chips" | "input">,
): boolean {
  const editor = draft.editor;
  if (!editor) return false;
  if (!editor.chipID) return editor.text !== draft.input;
  const part = draft.chips.find((chip) => chip.id === editor.chipID)?.part;
  return part?.kind !== "text" || editor.text !== part.text;
}
interface DraftDiscard {
  readonly hasUnsent: boolean;
  current(): boolean;
  discard(): void;
}
export const emptyDraft = (): Draft => ({
  input: "",
  chips: [],
  mode: "normal",
});

/** Replace content without taking ownership of this draft's prompt choices. */
export function replaceDraftContent(
  draft: Draft,
  content: Pick<Draft, "input" | "chips" | "mode">,
): Draft {
  const next = {
    ...draft,
    input: content.input,
    chips: content.chips,
    mode: content.mode,
  };
  delete next.editor;
  return next;
}

/** Clear submitted content while retaining explicit next-prompt choices. */
export function clearDraft(draft: Draft): Draft {
  return replaceDraftContent(draft, emptyDraft());
}

export const draftHasInput = (draft: Readonly<Draft>) =>
  !!draft.input || draft.chips.length > 0 || !!draft.editor;
const isReading = (draft: Draft) => draft.chips.some((chip) => chip.pending);

/** Recall adds the captured content before the current draft. Inline chip
 * coordinates remain relative to the merged text; independent files stay files. */
function mergeRecalledDraft(current: Draft, recalled: Draft): Draft {
  if (!draftHasInput(current)) return recalled;
  const prefix = recalled.input +
    (recalled.input && current.input ? "\n\n" : "");
  const ids = new Set(current.chips.map((chip) => chip.id));
  const recovered = recalled.chips.map((chip) =>
    ids.has(chip.id) ? { ...chip, id: randomID() } : chip
  );
  return {
    ...current,
    input: prefix + current.input,
    chips: [
      ...recovered,
      ...current.chips.map((chip) =>
        chip.start === undefined || chip.end === undefined ? chip : {
          ...chip,
          start: chip.start + prefix.length,
          end: chip.end + prefix.length,
        }
      ),
    ],
    ...(current.editor && !current.editor.chipID
      ? {
        editor: {
          text: recalled.input +
            (recalled.input && current.editor.text ? "\n\n" : "") +
            current.editor.text,
        },
      }
      : {}),
  };
}

/** Only finish an already-owned attachment read through a retired writer. */
function finishReading(draft: Draft, change: DraftChange): Draft {
  if (typeof change !== "function" || !isReading(draft)) return draft;
  const next = change(draft);
  if (next === draft || next.chips.length !== draft.chips.length) return draft;
  const { chips: _previous, ...previous } = draft;
  const { chips: _next, ...content } = next;
  if (
    Object.keys(previous).length !== Object.keys(content).length ||
    Object.keys(previous).some((key) => {
      const field = key as keyof typeof previous;
      return !Object.hasOwn(content, field) ||
        previous[field] !== content[field];
    }) || next.chips.some((chip, i) => {
      const old = draft.chips[i];
      return chip !== old &&
        (chip.id !== old.id || !old.pending || chip.pending);
    })
  ) return draft;
  return next;
}

/** Browser-lifetime drafts, keyed by server and session, never session content. */
export interface Drafts {
  snapshot(): unknown;
  restore(value: unknown): void;
  readonly reverts: DraftReverts;
  readonly reloadFiles?: ReloadFiles;
  readonly prompts?: ReturnType<typeof createPromptRecords>;
  readonly promptReload?: import("./reload.ts").ReloadOwner;
  deletedPrompts(key: string): LocalPromptRecord[];
  get(key: string): Draft;
  /** Invocation-current, non-creating read without framework publication tracking. */
  current(key: string): Draft;
  writer(key: string): (change: DraftChange) => Draft;
  /** Park local text and offered request values without starting a send. */
  parkDeleted(
    key: string,
    inputs?: readonly string[],
    release?: () => void,
  ): void;
  captureSend(key: string, draft: Draft): DraftSendCapture;
  recall(
    key: string,
    prompts: readonly OutboxPrompt[],
    missing: ReadonlySet<string>,
    persist: () => Promise<void>,
    remove: () => Promise<boolean>,
    stop?: boolean,
  ): Promise<{ accepted: boolean; recovery?: DraftRecovery }>;
  recallRecords?(
    key: string,
    prompts: readonly OutboxPrompt[],
    remove: () => Promise<import("./prompt-record.ts").RecallVerdict>,
  ): Promise<void>;
  pendingSends(): { key: string; messageID: string; intent?: ClientIntent }[];
  reconcileSend(
    key: string,
    messageID: string,
    verdict: "settled" | "recover" | { source: string },
    fallback?: Draft,
  ): void;
  resumeSend(key: string, messageID: string, check: () => void):
    | ((outcome: SendOutcome) => boolean | void)
    | undefined;
  recoveries(key: string): readonly DraftRecovery[];
  reconciledRecoveries(key: string): readonly DraftRecovery[];
  orphanRecoveries(): readonly DraftRecovery[];
  serverKeys(sidecarId: string): string[];
  /** Destructive consent can release only this version of the key's custody. */
  captureDiscard(key: string): DraftDiscard;
  drop(key: string): void;
  subscribe(listener: () => void): () => void;
}
export function createDrafts(
  factory: StateFactory = createState,
  attachments?: {
    scope: string | DraftAttachmentDB;
    unavailable(file: ReloadFile): void;
    savePrompts?(records: readonly PromptRecord[]): void;
  },
): Drafts {
  const values = new Map<string, DraftOwner>();
  const database = typeof attachments?.scope === "string"
    ? draftAttachmentDB(attachments.scope)
    : attachments?.scope;
  type StoredFile = { ref: ReloadFile; bytes: string; persisted: boolean };
  const files = new Map<string, StoredFile>();
  let checkpointFiles = new Set<string>();
  let restoringFiles = false;
  const notices = new Set<string>();
  const operations = new Set<Promise<void>>();
  const missing = (file: ReloadFile) => {
    const id = draftAttachmentKey(file.draft, file.attachment);
    if (notices.has(id)) return;
    notices.add(id);
    attachments?.unavailable(file);
  };
  const queue = (work: Promise<void>) => {
    operations.add(work);
    void work.finally(() => operations.delete(work));
  };
  const store = factory({ revision: 0 });
  const prompts = attachments?.savePrompts && createPromptRecords({
    save(records) {
      // New references must be available to the encoder, but files reachable
      // from the last checkpoint remain live until the write succeeds.
      syncFiles(records, false);
      attachments.savePrompts!(records);
    },
    publish: publishPrompts,
  });
  function publishPrompts() {
    changed();
  }
  function newOwner(draft: Draft, key = ""): DraftOwner {
    let fallback = draft;
    if (
      prompts && draft.mode === "normal" && draftHasInput(draft) &&
      !prompts.draft(key)
    ) {
      prompts.updateDraft(key, draft, true);
      fallback = clearDraft(draft);
    }
    return {
      get draft() {
        return prompts?.draft(key)?.content ?? fallback;
      },
      set draft(next) {
        if (prompts && next.mode === "normal") {
          const retain = draftHasInput(next);
          fallback = retain ? clearDraft(next) : next;
          prompts.updateDraft(key, next, retain);
        } else {
          fallback = next;
          prompts?.updateDraft(key, next, false);
        }
      },
      revision: 0,
      captures: new Map(),
      writer: {},
    };
  }
  const current = (key: string) =>
    prompts?.draft(key)?.content ?? values.get(key)?.draft ?? emptyDraft();
  const get = (key: string): Draft => {
    void store.state.revision;
    return current(key);
  };
  const changed = () => {
    syncFiles();
    store.update((state) => {
      state.revision++;
    });
  };
  const assign = (key: string, owner: DraftOwner, draft: Draft) => {
    owner.draft = draft;
    owner.revision++;
    reverts.changed(key);
  };
  const rotateWriter = (owner: DraftOwner): object | undefined => {
    const reading = isReading(owner.draft)
      ? owner.reading ?? owner.writer
      : undefined;
    owner.writer = {};
    owner.reading = undefined;
    return reading;
  };
  const writer = (key: string, transaction = false) => {
    let owner = values.get(key);
    if (!owner) {
      owner = newOwner(emptyDraft(), key);
      values.set(key, owner);
    }
    const captured = owner, identity = owner.writer;
    return (change: DraftChange): Draft => {
      if (values.get(key) !== captured) return current(key);
      if (captured.writer !== identity) {
        if (captured.reading === identity) {
          const next = finishReading(captured.draft, change);
          if (next !== captured.draft) {
            assign(key, captured, next);
            if (!isReading(next)) captured.reading = undefined;
            changed();
          }
        } else {
          for (const value of captured.captures.values()) {
            if (value.reading !== identity || !value.saved.draft) continue;
            const next = finishReading(value.saved.draft, change);
            if (next !== value.saved.draft) {
              value.saved.draft = next;
              if (!isReading(next)) value.reading = undefined;
              changed();
            }
            break;
          }
        }
        return captured.draft;
      }
      const previous = captured.draft;
      const next = typeof change === "function" ? change(previous) : change;
      if (next !== previous) {
        captured.draft = next;
        captured.revision++;
        if (!transaction) reverts.changed(key);
        changed();
      }
      return next;
    };
  };
  const reverts = createDraftReverts({
    current,
    writer: (key) => writer(key, true),
  });
  function syncFiles(
    next = prompts?.snapshot() as readonly PromptRecord[] | undefined,
    prune = true,
  ) {
    if (!database || restoringFiles) return;
    const live = new Set<string>();
    const retain = (key: string, draft?: Draft) => {
      for (const chip of draft?.chips ?? []) {
        const p = chip.part;
        if (
          p.kind !== "file" || p.source !== "upload" || chip.pending ||
          chip.error || typeof p.dataBase64 !== "string"
        ) continue;
        let file = storedFile(p);
        if (!file) {
          const attachment = files.has(draftAttachmentKey(key, chip.id))
            ? randomID()
            : chip.id;
          const ref = { draft: key, attachment, name: p.name, mime: p.mime };
          const owned: StoredFile = {
            ref,
            bytes: p.dataBase64,
            persisted: false,
          };
          file = owned;
          files.set(draftAttachmentKey(key, attachment), owned);
          queue(
            database.put(key, attachment, owned.bytes).then(() => {
              owned.persisted = true;
            }, () => {
              if (
                files.get(draftAttachmentKey(key, attachment)) === owned
              ) missing(ref);
            }),
          );
        }
        live.add(draftAttachmentKey(file.ref.draft, file.ref.attachment));
      }
    };
    for (const [key, owner] of values) {
      // The DraftOwner getter projects the canonical prompt; it is not a
      // second upload owner under the composer's current session key.
      if (!prompts?.draft(key)) retain(key, owner.draft);
      for (const { saved } of owner.captures.values()) retain(key, saved.draft);
      retain(key, reverts.before(key));
    }
    for (const row of next ?? []) {
      if (row.phase !== "merged") retain(promptPartition(row), row.content);
    }
    if (!prune) return;
    for (const [id, file] of files) {
      if (live.has(id) || checkpointFiles.has(id)) continue;
      files.delete(id);
      queue(
        database.remove(file.ref.draft, file.ref.attachment).catch(() => {}),
      );
    }
  }
  // Keep exactly the same handle alive that the reload encoder will use.
  function storedFile(
    part: { name: string; mime: string; dataBase64: string },
  ) {
    return [...files.values()].find(({ ref, bytes }) =>
      ref.name === part.name && ref.mime === part.mime &&
      bytes === part.dataBase64
    );
  }
  const reloadFiles: ReloadFiles | undefined = database && {
    lookup(part) {
      const file = storedFile(part);
      if (file) return file.ref;
      // Projections can outlive the draft (e.g. after the native start receipt).
      // Their local preview is optional and cannot become another byte owner.
      return { draft: "", attachment: "", name: part.name, mime: part.mime };
    },
    async load(refs, complete = true) {
      restoringFiles = true;
      const unique = new Map(
        refs.filter((ref) => ref.draft && ref.attachment).map((ref) => [
          draftAttachmentKey(ref.draft, ref.attachment),
          ref,
        ]),
      );
      for (const [id, ref] of unique) {
        const bytes = await database.get(ref.draft, ref.attachment).catch(() =>
          undefined
        );
        if (typeof bytes === "string") {
          files.set(id, { ref, bytes, persisted: true });
        } else missing(ref);
      }
      // Never sweep another tab's keyspace. Unreferenced writes in this tab can
      // remain after a stopped process or an interrupted discard.
      if (complete) {
        await database.sweep(new Set([...unique.keys(), ...files.keys()]))
          .catch(
            () => {},
          );
      }
    },
    restored: retainCheckpointFiles,
    saved: retainCheckpointFiles,
    read: (ref) =>
      files.get(draftAttachmentKey(ref.draft, ref.attachment))?.bytes,
    async flush() {
      while (operations.size) await Promise.all(operations);
    },
    retained: () => [...files.values()].every((file) => file.persisted),
  };
  function retainCheckpointFiles(references: readonly ReloadFile[]) {
    restoringFiles = false;
    // Unmounted or deferred checkpoint owners still own these bytes.
    checkpointFiles = new Set(
      references.map(({ draft, attachment }) =>
        draftAttachmentKey(draft, attachment)
      ),
    );
    syncFiles();
  }
  const active = (key: string, owner: DraftOwner, id: string, value: Capture) =>
    values.get(key) === owner && owner.captures.get(id) === value;
  const offer = (
    key: string,
    owner: DraftOwner,
    id: string,
    value: Capture,
    kind: DraftRecovery["kind"],
    cause?: DraftRecovery["cause"],
    publish = true,
  ) => {
    if (!value.saved.draft) return;
    if (value.recovery?.kind === kind && value.recovery.cause === cause) return;
    const offered = () =>
      active(key, owner, id, value) && value.recovery === recovery;
    const recovery: DraftRecovery = {
      id,
      kind,
      cause,
      source: value.saved.source,
      ...(cause === "orphan" ? { put: putInComposer } : {}),
      get draft() {
        void store.state.revision;
        return value.saved.draft ?? emptyDraft();
      },
      run() {
        const recovered = value.saved.draft;
        if (!offered() || !recovered) return;
        if (kind === "uncertain") return value.check?.();
        if (cause === "orphan") return;
        if (cause === "not-sent") {
          owner.captures.delete(id);
          writer(key)((current) => mergeRecalledDraft(current, recovered));
          return;
        }
        if (cause === "deleted-close") {
          const current = owner.draft;
          const reading = rotateWriter(owner);
          owner.reading = value.reading;
          if (draftHasInput(current)) {
            value.saved.draft = current;
            value.reading = reading;
            // Old Recover/X applies only to the copy previously offered.
            delete value.recovery;
            offer(key, owner, id, value, kind, cause, false);
          } else owner.captures.delete(id);
          assign(key, owner, recovered);
          changed();
          return;
        }
        // Exchange at the sole draft owner. Late native evidence cannot retire
        // the newer draft parked by this exchange.
        value.saved.draft = owner.draft;
        value.saved.waiting = false;
        if (!draftHasInput(value.saved.draft)) owner.captures.delete(id);
        else if (cause === "stop-unconfirmed") {
          offer(key, owner, id, value, "recoverable");
        }
        writer(key)(recovered);
      },
      discard() {
        if (!offered()) return;
        if (value.saved.waiting) {
          // Keep the correlation for reload/late native evidence, not the copy.
          delete value.saved.draft;
          delete value.saved.offer;
          delete value.saved.vacancy;
          delete value.recovery;
        } else owner.captures.delete(id);
        changed();
      },
    };
    function putInComposer(destination: string): boolean {
      const recovered = value.saved.draft;
      if (!offered() || !recovered || !destination || key === destination) {
        return false;
      }
      writer(destination)((current) => appendPrompt(current, recovered));
      owner.captures.delete(id);
      changed();
      return true;
    }
    value.saved.offer = { kind, cause };
    value.recovery = recovery;
    if (publish) changed();
  };
  const resumeSend: Drafts["resumeSend"] = (key, id, check) => {
    const owner = values.get(key);
    const value = owner?.captures.get(id);
    if (!owner || !value?.saved.waiting || value.check) return;
    value.check = check;
    return (outcome) => {
      if (!active(key, owner, id, value) || !value.saved.waiting) return;
      if (outcome.kind === "accepted" || outcome.kind === "committed") return;
      if (outcome.kind === "started") {
        owner.captures.delete(id);
        changed();
      } else if (outcome.kind === "failed" && outcome.verifiedAbsent) {
        offer(key, owner, id, value, "recoverable", "not-sent");
      } else if (outcome.kind === "unconfirmed" && outcome.stop) {
        offer(key, owner, id, value, "recoverable", "stop-unconfirmed");
      } else if (outcome.kind === "withdrawn" && outcome.recall) {
        const recalled = value.saved.draft;
        owner.captures.delete(id);
        if (recalled) {
          writer(key)((current) => mergeRecalledDraft(current, recalled));
        } else changed();
        return !!recalled;
      } else if (
        outcome.kind === "unconfirmed" ||
        outcome.kind === "failed" && outcome.certainty === "uncertain"
      ) {
        // Preserve only the independent kept-copy custody actions. The live
        // composer never presents this as a separate send verdict.
        if (!value.saved.offer?.cause) {
          offer(key, owner, id, value, "uncertain");
        }
      } else {
        value.saved.waiting = false;
        const draft = value.saved.draft;
        if (!draft) {
          owner.captures.delete(id);
          changed();
          return;
        }
        if (owner.revision === value.saved.vacancy) {
          owner.captures.delete(id);
          writer(key)(draft);
          return true;
        }
        offer(
          key,
          owner,
          id,
          value,
          "recoverable",
          outcome.kind === "withdrawn" ? "withdrawn" : undefined,
        );
      }
    };
  };
  const drop = (key: string) => {
    reverts.drop(key);
    prompts?.updateDraft(key, emptyDraft(), false);
    if (values.delete(key)) changed();
  };
  function reconcileSend(
    key: string,
    messageID: string,
    verdict: "settled" | "recover" | { source: string },
    fallback?: Draft,
  ): void {
    let owner = values.get(key);
    const capture = owner?.captures.get(messageID);
    if (capture && (!capture.saved.waiting || capture.check)) return;
    const draft = capture ? capture.saved.draft : fallback;
    if (verdict === "settled" || !draft || !draftHasInput(draft)) {
      if (owner?.captures.delete(messageID)) changed();
      return;
    }
    owner ??= newOwner(emptyDraft(), key);
    values.set(key, owner);
    const source = typeof verdict === "object" ? verdict.source : undefined;
    const retained: Capture = { saved: { draft, waiting: false, source } };
    owner.captures.set(messageID, retained);
    offer(
      key,
      owner,
      messageID,
      retained,
      "recoverable",
      source ? "orphan" : "load-reconciliation",
    );
  }
  function orphanPromptRecovery(row: LocalPromptRecord): DraftRecovery {
    function discard() {
      prompts?.discardOrphan(row);
    }
    function put(destination: string): boolean {
      if (
        !destination || destination === row.session ||
        prompts?.get(row.messageID) !== row
      ) return false;
      writer(destination)((current) => appendPrompt(current, row.content));
      return !!prompts?.discardOrphan(row);
    }
    return {
      id: row.messageID,
      kind: "recoverable",
      cause: "orphan",
      source: row.orphanSource,
      draft: row.content,
      put,
      discard,
      run() {},
    };
  }
  return {
    reloadFiles,
    prompts,
    deletedPrompts(key) {
      void store.state.revision;
      return prompts?.deletedPrompts(key) ?? [];
    },
    promptReload: prompts && {
      snapshot: prompts.snapshot,
      restore(value) {
        prompts.restore(value as PromptRecord[]);
      },
      inputs: promptRecordInputs,
    },
    async recallRecords(key, inputs, remove) {
      if (!prompts) return;
      await prompts.recall(
        inputs.map((input) => ({
          messageID: input.messageID,
          session: key,
          phase: "draft",
          content: recalledPromptDraft([input], new Set()),
        })),
        remove,
      );
    },
    snapshot: () => {
      if (
        [...values.values()].some(({ draft, captures }) =>
          [draft, ...[...captures.values()].map((value) => value.saved.draft)]
            .some((value) => value?.chips.some((chip) => chip.pending))
        )
      ) {
        throw new Error(
          "Wait for attachments to finish reading before reloading",
        );
      }
      return {
        drafts: [...values].map((
          [key, value],
        ) => [
          key,
          prompts?.draft(key) ? clearDraft(value.draft) : value.draft,
        ]),
        // Keep the existing reload wire shape for these recovery entries.
        sends: [...values].flatMap(([key, owner]) =>
          owner.captures.size
            ? [{
              key,
              revision: owner.revision,
              items: [...owner.captures].map((
                [id, value],
              ) => [id, value.saved]),
            }]
            : []
        ),
        reverts: reverts.snapshot(),
      };
    },
    restore(value) {
      const recover = (draft: Draft) => ({
        ...draft,
        chips: draft.chips.map((chip) => {
          const part = chip.part;
          return part.kind === "file" && part.source === "upload" &&
              typeof part.dataBase64 !== "string"
            ? {
              ...chip,
              error: failureValue(
                new RequestFailure({
                  code: "attachment.unavailable",
                  diagnosticID: randomID(),
                  retry: "new-intent",
                  facts: {
                    reason: `Attach ${part.name} again before sending.`,
                  },
                }),
              ),
              part: { ...part, dataBase64: "" },
            }
            : chip;
        }),
      });
      const snapshot = value as {
        drafts: [string, Draft][];
        sends?: {
          key: string;
          revision: number;
          items: [string, SavedCapture][];
        }[];
        reverts: unknown;
      };
      for (const [key, draft] of snapshot.drafts) {
        values.set(key, newOwner(recover(draft), key));
      }
      for (const { key, revision, items } of snapshot.sends ?? []) {
        const owner = values.get(key);
        if (!owner) throw new Error("Captured send has no draft owner");
        owner.revision = revision;
        for (const [id, saved] of items) {
          const value = {
            saved: { ...saved, draft: saved.draft && recover(saved.draft) },
          };
          owner.captures.set(id, value);
          if (saved.offer) {
            offer(
              key,
              owner,
              id,
              value,
              saved.offer.kind,
              saved.offer.cause,
              false,
            );
          }
        }
      }
      reverts.restore(snapshot.reverts);
      changed();
    },
    reverts,
    get,
    current,
    writer: (key) => writer(key),
    parkDeleted(key, inputs = [], release) {
      const current = values.get(key);
      if (!current && !inputs.some(Boolean)) {
        release?.();
        return;
      }
      const owner = current ?? newOwner(emptyDraft(), key);
      values.set(key, owner);
      const park = (draft: Draft, reading?: object) => {
        const id = randomID();
        const value: Capture = { saved: { draft, waiting: false }, reading };
        owner.captures.set(id, value);
        offer(key, owner, id, value, "recoverable", "deleted-close", false);
      };
      for (const input of inputs) {
        if (input) park({ ...clearDraft(owner.draft), input });
      }
      const reading = rotateWriter(owner);
      if (draftHasInput(owner.draft)) {
        park(owner.draft, reading);
        assign(key, owner, clearDraft(owner.draft));
      } else owner.revision++; // An old send must not refill the closed view.
      release?.();
      changed();
    },
    captureSend(key, draft) {
      const owner = values.get(key);
      const writerIdentity = owner?.writer;
      const revision = owner?.draft === draft ? owner.revision : undefined;
      const captured = structuredClone(draft);
      let taken = false;
      return {
        draft: captured,
        promptID: prompts?.draft(key)?.messageID,
        accept() {
          if (
            taken || !owner || values.get(key) !== owner ||
            owner.writer !== writerIdentity
          ) return;
          taken = true;
          if (revision === owner.revision) writer(key)(clearDraft(owner.draft));
        },
        recovery: (id) => owner?.captures.get(id)?.recovery,
        take(id, check, intent) {
          if (
            taken || !owner || values.get(key) !== owner ||
            owner.writer !== writerIdentity || owner.captures.has(id)
          ) return;
          taken = true;
          const vacancy = revision === owner.revision
            ? revision + 1
            : undefined;
          owner.captures.set(id, {
            saved: { draft: captured, vacancy, intent, waiting: true },
          });
          if (vacancy !== undefined) writer(key)(clearDraft(owner.draft));
          return resumeSend(key, id, check);
        },
      };
    },
    async recall(key, prompts, missing, persist, remove, stop) {
      const first = prompts[0];
      if (!first) return { accepted: false };
      const owner = values.get(key) ?? newOwner(emptyDraft(), key);
      values.set(key, owner);
      const id = `recall:${first.messageID}`;
      const draft = recalledPromptDraft(prompts, missing);
      // The recovery record is written and read back before the server is
      // permitted to erase its copy. A lost response still leaves this copy.
      const recovery: Capture = { saved: { draft, waiting: false } };
      owner.captures.set(id, recovery);
      offer(key, owner, id, recovery, "recoverable");
      await persist();
      const recalled = await remove();
      if (recalled && stop && draftHasInput(owner.draft)) {
        return { accepted: true, recovery: recovery.recovery };
      }
      if (owner.captures.get(id) === recovery) owner.captures.delete(id);
      if (recalled) {
        writer(key)((current) => mergeRecalledDraft(current, draft));
      } else changed();
      return { accepted: recalled };
    },
    pendingSends: () =>
      [...values].flatMap(([key, owner]) =>
        [...owner.captures].flatMap(([messageID, { saved, check }]) =>
          saved.waiting && !check
            ? [{ key, messageID, intent: saved.intent }]
            : []
        )
      ),
    reconcileSend,
    reconciledRecoveries(key) {
      return this.recoveries(key).filter(({ cause }) =>
        cause === "load-reconciliation"
      );
    },
    orphanRecoveries() {
      void store.state.revision;
      return [
        ...(prompts?.snapshot() ?? []).flatMap((row) =>
          row.phase !== "merged" && row.orphanSource
            ? [orphanPromptRecovery(row)]
            : []
        ),
        ...[...values.values()].flatMap(({ captures }) =>
          [...captures.values()].flatMap(({ recovery }) =>
            recovery?.cause === "orphan" ? [recovery] : []
          )
        ),
      ];
    },
    resumeSend,
    recoveries(key) {
      void store.state.revision;
      const owner = values.get(key);
      return owner
        ? [...owner.captures.values()].flatMap(({ recovery }) =>
          recovery ? [recovery] : []
        )
        : [];
    },
    serverKeys(sidecarId) {
      const prefix = sessionKey(sidecarId, "");
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },
    captureDiscard(key) {
      const owner = values.get(key);
      const revision = owner?.revision;
      const before = reverts.before(key);
      const kept = () =>
        [...(owner?.captures.values() ?? [])].flatMap(
          ({ saved }) => saved.draft ? [saved.draft] : [],
        );
      const copies = kept();
      const current = () => {
        if (
          values.get(key) !== owner || owner?.revision !== revision ||
          reverts.before(key) !== before
        ) return false;
        const now = kept();
        return now.length === copies.length &&
          now.every((copy, i) => copy === copies[i]);
      };
      return {
        hasUnsent: !!owner && draftHasInput(owner.draft) || !!copies.length ||
          !!before && draftHasInput(before),
        current,
        discard() {
          if (current()) drop(key);
        },
      };
    },
    drop,
    subscribe: store.subscribe,
  };
}

export function recalledPromptDraft(
  prompts: readonly Pick<
    OutboxPrompt,
    "agent" | "model" | "variant" | "parts"
  >[],
  missing: ReadonlySet<string>,
): Draft {
  const first = prompts[0];
  const draft: Draft = {
    ...emptyDraft(),
    agent: first.agent,
    model: first.model,
    variant: first.variant,
  };
  for (const [index, prompt] of prompts.entries()) {
    const text = prompt.parts.flatMap((part) =>
      part.kind === "text" ? [part.text] : []
    ).join("");
    if (index && draft.input && text) draft.input += "\n\n";
    const offset = draft.input.length;
    draft.input += text;
    for (const part of prompt.parts) {
      if (part.kind !== "text") {
        const chip = recalledChip(part, text, offset);
        draft.chips.push({
          ...chip,
          ...(part.kind === "file" && part.source === "path" &&
              missing.has(part.path)
            ? {
              error: failureValue(
                new RequestFailure({
                  code: "attachment.unavailable",
                  diagnosticID: randomID(),
                  retry: "new-intent",
                  facts: {
                    reason: `Attach ${chip.label} again before sending.`,
                  },
                }),
              ),
            }
            : {}),
        });
      }
    }
  }
  return draft;
}
