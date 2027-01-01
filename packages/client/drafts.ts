// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ComposerInput,
  ledgerInputParts,
  type ModelRef,
  type OutboxInput,
  type OutboxPrompt,
  type PromptPart,
  randomID,
  sameModelRef,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { createDraftReverts, type DraftReverts } from "./draft-revert.ts";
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
  restoredRecord,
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

/** The composer draft a Send was made from, and its prompt record. The
 * prompt record owns the send from here (D117); this carries no custody. */
export interface DraftSendCapture {
  readonly draft: Draft;
  readonly activation?: string;
  readonly promptID?: string;
  /** Which choice each sent selection field was: a later choice of the same
   * value is a new one, so its admission does not consume it. */
  readonly choices?: DraftChoices;
}

/** A draft kept apart from the composer: recall's safety copy, a closed
 * deleted session's draft, or one from a removed server. */
export interface DraftRecovery {
  readonly id: string;
  readonly kind: "recoverable";
  readonly cause?: "deleted-close" | "orphan";
  readonly source?: string;
  put?(destination: string): boolean;
  readonly draft: Draft;
  run(): void;
  discard(): void;
}

type RecoveryOffer = Pick<DraftRecovery, "kind" | "cause">;
type SavedCapture = {
  source?: string;
  draft?: Draft;
  offer?: RecoveryOffer;
};
/** Fields of a capture saved by an older version, which held a send. */
type LegacyCapture = Omit<SavedCapture, "offer"> & {
  waiting?: boolean;
  offer?: { kind: string; cause?: string };
};
type Capture = {
  saved: SavedCapture;
  recovery?: DraftRecovery;
  reading?: object;
};

const legacySendCauses: ReadonlySet<string> = new Set([
  "withdrawn",
  "stop-unconfirmed",
  "not-sent",
  "load-reconciliation",
]);
/** An older version's send custody: a capture still waiting for its send, or
 * a recovery only a send offered. The prompt owner takes these over. Recall's
 * safety copy, Recover's exchange and parked deleted drafts stay recoveries. */
export function legacySendCapture(saved: LegacyCapture): boolean {
  return !!saved.waiting || saved.offer?.kind === "uncertain" ||
    legacySendCauses.has(saved.offer?.cause ?? "");
}
type DraftOwner = {
  draft: Draft;
  setFallbackSelection(selection: DraftSelection): void;
  consumeFallbackSelection(sent: Draft, unchanged: ChoiceUnchanged): boolean;
  /** The stamp of each selection field's latest change. */
  choices: DraftChoices;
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
  /** Adapter kind selected for a client-side draft (never a raw instanceID). */
  slot?: string;
  agent?: string;
  model?: ModelRef;
  /** Missing means inherit; an own undefined value means explicitly Default. */
  variant?: string;
  editor?: { text: string; chipID?: string; chips?: Chip[] };
}
type DraftSelection = Pick<Draft, "agent" | "model" | "variant" | "slot">;
type ChoiceField = keyof DraftSelection;
const choiceFields: readonly ChoiceField[] = [
  "agent",
  "model",
  "variant",
  "slot",
];
/** Per selection field, the stamp of its latest change on this draft. */
export type DraftChoices = Readonly<Partial<Record<ChoiceField, number>>>;
type ChoiceUnchanged = (field: ChoiceField) => boolean;

function sameChoice(field: ChoiceField, previous: Draft, next: Draft): boolean {
  if (field === "model") {
    return previous.model === next.model ||
      sameModelRef(previous.model, next.model);
  }
  if (field === "variant") {
    return Object.hasOwn(previous, "variant") ===
        Object.hasOwn(next, "variant") && previous.variant === next.variant;
  }
  return previous[field] === next[field];
}

/** Each change of a selection field is a new choice, even back to an earlier
 * value: picking B and then A again after sending A is a deliberate A. */
export function stampChoices(
  choices: DraftChoices,
  previous: Draft,
  next: Draft,
  stamp: () => number,
): DraftChoices {
  let result = choices;
  for (const field of choiceFields) {
    if (!sameChoice(field, previous, next)) {
      result = { ...result, [field]: stamp() };
    }
  }
  return result;
}

/** A field is still the sent choice when no change was stamped since Send. */
export function choiceUnchanged(
  current: DraftChoices,
  sent: DraftChoices | undefined,
): ChoiceUnchanged {
  return (field) => !sent || (current[field] ?? 0) === (sent[field] ?? 0);
}

function draftSelection(draft?: Draft): DraftSelection {
  if (!draft) return {};
  const { agent, model, variant, slot } = draft;
  return {
    ...(agent === undefined ? {} : { agent }),
    ...(model === undefined ? {} : { model }),
    ...(Object.hasOwn(draft, "variant") ? { variant } : {}),
    ...(slot === undefined ? {} : { slot }),
  };
}

function replaceDraftSelection(draft: Draft, selection: DraftSelection): Draft {
  const {
    agent: _agent,
    model: _model,
    variant: _variant,
    slot: _slot,
    ...rest
  } = draft;
  return { ...rest, ...selection };
}

export type DraftChange = Draft | ((current: Draft) => Draft);
/** Compare the editor's buffer to the one record it would replace. */
export function draftEditorDirty(
  draft: Pick<Draft, "editor" | "chips" | "input">,
): boolean {
  const editor = draft.editor;
  if (!editor) return false;
  if (!editor.chipID) {
    return editor.text !== draft.input ||
      editor.chips !== undefined &&
        JSON.stringify(editor.chips) !== JSON.stringify(draft.chips);
  }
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

/** Retire the exact choices admitted by this Send, leaving later edits alone,
 * including a later choice of the same value. */
export function consumeSentDraftSelection(
  fallback: Draft,
  sent: Draft,
  unchanged: ChoiceUnchanged = () => true,
): Draft {
  const selection = draftSelection(fallback);
  const before = Object.keys(selection).length;
  if (unchanged("agent") && selection.agent === sent.agent) {
    delete selection.agent;
  }
  if (unchanged("model") && sameModelRef(selection.model, sent.model)) {
    delete selection.model;
  }
  if (unchanged("slot") && selection.slot === sent.slot) delete selection.slot;
  if (
    unchanged("variant") && Object.hasOwn(sent, "variant") &&
    selection.variant === sent.variant
  ) {
    delete selection.variant;
  }
  return Object.keys(selection).length === before
    ? fallback
    : replaceDraftSelection(fallback, selection);
}

export const draftHasInput = (draft: Readonly<Draft>) =>
  !!draft.input || draft.chips.length > 0 || !!draft.editor;

/** Whether a draft has meaningful unsent content (non-whitespace text or
 * attached chips/files), excluding whitespace-only text and selection-only state. */
export function draftHasUnsentContent(draft: Readonly<Draft>): boolean {
  if (draft.input.trim().length > 0 || draft.chips.length > 0) return true;
  if (draft.editor) {
    if (draft.editor.text.trim().length > 0) return true;
    if ((draft.editor.chips?.length ?? 0) > 0) return true;
  }
  return false;
}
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
  const staged = current.editor && !current.editor.chipID
    ? mergeRecalledDraft({
      ...current,
      input: current.editor.text,
      chips: current.editor.chips ?? current.chips,
      editor: undefined,
    }, recalled)
    : undefined;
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
    ...(staged
      ? {
        editor: {
          text: staged.input,
          chips: staged.chips,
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
  appendText(key: string, text: readonly string[]): void;
  /** Park local text and offered request values without starting a send. */
  parkDeleted(
    key: string,
    inputs?: readonly string[],
    release?: () => void,
  ): void;
  captureSend(key: string, draft: Draft): DraftSendCapture;
  consumeSentSelection(key: string, sent: Draft, choices?: DraftChoices): void;
  recall(
    key: string,
    prompts: readonly OutboxInput[],
    missing: ReadonlySet<string>,
    persist: () => Promise<void>,
    remove: () => Promise<boolean>,
    stop?: boolean,
  ): Promise<{ accepted: boolean; recovery?: DraftRecovery }>;
  recallRecords?(
    key: string,
    prompts: readonly OutboxInput[],
    remove: () => Promise<import("./prompt-record.ts").RecallVerdict>,
  ): Promise<void>;
  recoveries(key: string): readonly DraftRecovery[];
  /** Hand an older version's saved sends to the prompt owner, once the
   * reload is ready to write them. */
  adoptLegacySends(): void;
  orphanRecoveries(): readonly DraftRecovery[];
  serverKeys(sidecarId: string): string[];
  unsentKeys(sidecarId?: string): string[];
  /** Move draft state and prompt custody in place, preserving messageID and retainedFrom. */
  rehome?(fromKey: string, toKey: string): boolean;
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
    /** Sends sealed for the wire, kept across tabs (addendum 6). */
    durablePrompts?: import("./prompt-record.ts").DurableSends;
    onDrop?(key: string): void;
  },
): Drafts {
  const values = new Map<string, DraftOwner>();
  /** An older version's saved sends, until the prompt owner adopts them. */
  let legacySends: { key: string; messageID: string; draft: Draft }[] = [];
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
    ...(attachments.durablePrompts
      ? { durable: attachments.durablePrompts }
      : {}),
  });
  function publishPrompts() {
    changed();
  }
  function newOwner(draft: Draft, key = ""): DraftOwner {
    let fallback = draft;
    // Every composer send is a prompt record (addendum 1): a shell-mode
    // draft is one too, so its Send takes the composer's own record.
    if (prompts && draftHasInput(draft) && !prompts.draft(key)) {
      prompts.updateDraft(key, draft, true);
      fallback = clearDraft(draft);
    }
    return {
      get draft() {
        return prompts?.draft(key)?.content ?? fallback;
      },
      set draft(next) {
        if (prompts) {
          const retain = draftHasInput(next);
          fallback = retain ? clearDraft(next) : next;
          prompts.updateDraft(key, next, retain);
        } else fallback = next;
      },
      setFallbackSelection(selection) {
        fallback = replaceDraftSelection(fallback, selection);
      },
      consumeFallbackSelection(sent, unchanged) {
        const next = consumeSentDraftSelection(fallback, sent, unchanged);
        if (next === fallback) return false;
        fallback = next;
        return true;
      },
      choices: {},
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
  let choiceStamp = 0;
  const stamp = () => ++choiceStamp;
  const choose = (owner: DraftOwner, previous: Draft, next: Draft) => {
    owner.choices = stampChoices(owner.choices, previous, next, stamp);
  };
  const assign = (key: string, owner: DraftOwner, draft: Draft) => {
    choose(owner, owner.draft, draft);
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
        choose(captured, previous, next);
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
      for (
        const chip of [...draft?.chips ?? [], ...draft?.editor?.chips ?? []]
      ) {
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
    // An older version's send keeps its uploads until it is adopted.
    for (const { key, draft } of legacySends) retain(key, draft);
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
        if (cause === "orphan") return;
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
        if (!draftHasInput(value.saved.draft)) owner.captures.delete(id);
        writer(key)(recovered);
      },
      discard() {
        if (!offered()) return;
        owner.captures.delete(id);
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
  const drop = (key: string) => {
    reverts.drop(key);
    prompts?.updateDraft(key, emptyDraft(), false);
    attachments?.onDrop?.(key);
    if (values.delete(key)) changed();
  };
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
  function appendText(key: string, text: readonly string[]) {
    const suffix = text.join("\n\n");
    if (!suffix) return;
    function append(input: string) {
      return input ? `${input}\n\n${suffix}` : suffix;
    }
    writer(key)((current) => ({
      ...current,
      input: append(current.input),
      ...(current.editor && !current.editor.chipID
        ? { editor: { ...current.editor, text: append(current.editor.text) } }
        : {}),
    }));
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
        // Saved by this or an older version: kept as this version keeps it.
        prompts.restore((value as PromptRecord[]).map(restoredRecord));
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
          content: recalledInputDraft([input], new Set()),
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
        // An older version's sends not adopted yet keep their old shape.
        sends: [...values].flatMap(([key, owner]) => {
          const legacy = legacySends.filter((send) => send.key === key);
          return owner.captures.size || legacy.length
            ? [{
              key,
              revision: owner.revision,
              items: [
                ...[...owner.captures].map((
                  [id, value],
                ): [string, LegacyCapture] => [id, value.saved]),
                ...legacy.map(({ messageID, draft }): [
                  string,
                  LegacyCapture,
                ] => [messageID, { draft, waiting: true }]),
              ],
            }]
            : [];
        }),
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
          items: [string, LegacyCapture][];
        }[];
        reverts: unknown;
      };
      for (const [key, draft] of snapshot.drafts) {
        values.set(key, newOwner(recover(draft), key));
      }
      legacySends = [];
      for (const { key, revision, items } of snapshot.sends ?? []) {
        const owner = values.get(key);
        if (!owner) throw new Error("Captured send has no draft owner");
        owner.revision = revision;
        for (const [id, legacy] of items) {
          const draft = legacy.draft && recover(legacy.draft);
          // An older version's send custody moves to the prompt owner once
          // the reload is ready (adoptLegacySends). Nothing is resent or
          // dropped; until then it stays here.
          if (legacySendCapture(legacy) && prompts) {
            if (draft && draftHasInput(draft)) {
              legacySends.push({ key, messageID: id, draft });
            }
            continue;
          }
          const saved: SavedCapture = {
            ...(legacy.source === undefined ? {} : { source: legacy.source }),
            ...(draft ? { draft } : {}),
            ...(legacy.offer?.cause === "deleted-close" ||
                legacy.offer?.cause === "orphan"
              ? { offer: { kind: "recoverable", cause: legacy.offer.cause } }
              : legacy.offer
              ? { offer: { kind: "recoverable" } }
              : {}),
          };
          const value = { saved };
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
    adoptLegacySends() {
      if (!prompts) return;
      legacySends = legacySends.filter(({ key, messageID, draft }) => {
        try {
          prompts.adopt({
            messageID,
            session: key,
            phase: "sending",
            content: draft,
          });
          return false;
        } catch (cause) {
          console.error("Legacy send upgrade diagnostic", cause);
          return true;
        }
      });
    },
    get,
    current,
    writer: (key) => writer(key),
    appendText,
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
        const value: Capture = { saved: { draft }, reading };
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
      const choices = values.get(key)?.choices;
      return {
        draft: structuredClone(draft),
        promptID: prompts?.draft(key)?.messageID,
        ...(choices ? { choices: { ...choices } } : {}),
      };
    },
    consumeSentSelection(key, sent, choices) {
      const owner = values.get(key);
      const unchanged = choiceUnchanged(owner?.choices ?? {}, choices);
      const open = prompts?.draft(key)?.content;
      const next = open && consumeSentDraftSelection(open, sent, unchanged);
      const fallbackChanged = owner?.consumeFallbackSelection(sent, unchanged);
      if (!fallbackChanged && open === next) return;
      if (owner) owner.revision++;
      reverts.changed(key);
      // Text entered while the first Send was admitting may already have
      // opened another prompt record with the same unconsumed choices.
      if (next && next !== open) prompts?.updateDraft(key, next, true);
      else changed();
    },
    async recall(key, prompts, missing, persist, remove, stop) {
      const first = prompts[0];
      if (!first) return { accepted: false };
      const owner = values.get(key) ?? newOwner(emptyDraft(), key);
      values.set(key, owner);
      const id = `recall:${first.messageID}`;
      const draft = recalledInputDraft(prompts, missing);
      // The recovery record is written and read back before the server is
      // permitted to erase its copy. A lost response still leaves this copy.
      const recovery: Capture = { saved: { draft } };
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
    unsentKeys(sidecarId) {
      void store.state.revision;
      const prefix = sidecarId === undefined
        ? undefined
        : sessionKey(sidecarId, "");
      const result = new Set<string>();
      for (const row of prompts?.snapshot() ?? []) {
        if (row.phase !== "draft" || row.orphanSource) continue;
        if (prefix !== undefined && !row.session.startsWith(prefix)) continue;
        if (draftHasUnsentContent(row.content)) result.add(row.session);
      }
      for (const [key, owner] of values) {
        if (result.has(key)) continue;
        if (prefix !== undefined && !key.startsWith(prefix)) continue;
        if (prompts?.draft(key)) continue;
        if (draftHasUnsentContent(owner.draft)) result.add(key);
      }
      return [...result];
    },
    rehome(fromKey, toKey) {
      if (!fromKey || !toKey || fromKey === toKey) return false;
      const source = values.get(fromKey);
      const existing = values.get(toKey);
      const sourceSelection = draftSelection(source?.draft);
      const ownSelection = draftSelection(existing?.draft);
      const hasOwnSelection = Object.keys(ownSelection).length > 0;
      const movedPrompts = prompts?.rehome(fromKey, toKey) ?? false;
      if (source) {
        const destination = existing ?? newOwner(source.draft, toKey);
        if (!movedPrompts) {
          const content = draftHasInput(source.draft)
            ? source.draft
            : destination.draft;
          destination.draft = replaceDraftSelection(
            content,
            hasOwnSelection ? ownSelection : sourceSelection,
          );
          destination.revision++;
        } else if (!hasOwnSelection) {
          // The moved PromptRecord still owns its content. Keep the choices
          // when Send removes that record from the composer projection.
          destination.setFallbackSelection(sourceSelection);
          destination.revision++;
        }
        // The choices travel with the selection they stamp.
        if (!hasOwnSelection) destination.choices = source.choices;
        for (const [id, capture] of source.captures) {
          destination.captures.set(id, capture);
        }
        values.set(toKey, destination);
        values.delete(fromKey);
        reverts.drop(fromKey);
        changed();
        return true;
      }
      if (movedPrompts) {
        changed();
        return true;
      }
      return false;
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

/** The composer draft ledger inputs stand for: what recall and Edit put
 * back. Shell commands return to shell mode; a command returns as typed, so
 * the composer sends it as a command again. */
export function recalledInputDraft(
  inputs: readonly (OutboxInput | ComposerInput)[],
  missing: ReadonlySet<string>,
): Draft {
  if (inputs.length && inputs.every((input) => input.kind === "shell")) {
    const first = inputs[0] as Extract<ComposerInput, { kind: "shell" }>;
    return {
      ...emptyDraft(),
      mode: "shell",
      input: inputs.map((input) => (input as typeof first).command).join("\n"),
      ...(first.agent === undefined ? {} : { agent: first.agent }),
      ...(first.model === undefined ? {} : { model: first.model }),
    };
  }
  return recalledPromptDraft(
    inputs.map((input) => ({
      parts: ledgerInputParts(input),
      agent: input.agent,
      model: input.model,
      variant: input.kind === "shell" ? undefined : input.variant,
      selectionEdits: input.kind === "shell" ? undefined : input.selectionEdits,
    })),
    missing,
  );
}

type RecalledSelection = Pick<
  OutboxPrompt,
  "agent" | "model" | "variant" | "selectionEdits"
>;

function recalledSelectionFields(prompt?: RecalledSelection): DraftSelection {
  if (!prompt) return {};
  const { agent, model, variant, selectionEdits } = prompt;
  return {
    ...(agent !== undefined &&
        (selectionEdits === undefined || selectionEdits.includes("agent"))
      ? { agent }
      : {}),
    ...(model !== undefined &&
        (selectionEdits === undefined || selectionEdits.includes("model"))
      ? { model }
      : {}),
    ...((selectionEdits === undefined
        ? model !== undefined
        : selectionEdits.includes("variant"))
      ? { variant }
      : {}),
  };
}

export function recalledPromptDraft(
  prompts: readonly (RecalledSelection & Pick<OutboxPrompt, "parts">)[],
  missing: ReadonlySet<string>,
): Draft {
  const draft: Draft = {
    ...emptyDraft(),
    ...recalledSelectionFields(prompts[0]),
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
