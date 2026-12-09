// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DurableStore,
  ReceiptKey,
  RequestRecord,
  Requests,
  RequestWriteCommands,
} from "@otk/store";
import type { ApplicationWrite } from "../storage/durable-commands.ts";
import type { LayoutCompletionCommands } from "../storage/layout-commands.ts";
import type { PreferenceCompletionCommands } from "../storage/preference-commands.ts";
import type { InboxCompletionCommands } from "../storage/inbox-commands.ts";
import type { DirectoryCompletionCommands } from "../storage/held-transcript-commands.ts";
import type { ApprovalCompletionCommands } from "../features/approval-writes.ts";
import type { SavedBranchCompletionCommands } from "../storage/saved-branch-commands.ts";
import type { ProgramCompletionCommands } from "../storage/program-commands.ts";
import type { SigningCompletionCommands } from "../storage/signing-commands.ts";
import type {
  ProjectMoveCompletion,
  ProjectTemplateCompletion,
  ProjectVisitCompletion,
} from "../storage/project-metadata-commands.ts";
import type { PromptCompletionCommands } from "../features/prompt-ledger/writes.ts";

import type { CreatedSessionCompletionCommands } from "../features/created-session-commands.ts";
import type { ProjectInactiveCompletion } from "../storage/inbox-observer-commands.ts";

type LocalCompletions =
  & CreatedSessionCompletionCommands
  & ProjectInactiveCompletion
  & LayoutCompletionCommands
  & PreferenceCompletionCommands
  & InboxCompletionCommands
  & DirectoryCompletionCommands
  & ApprovalCompletionCommands
  & SavedBranchCompletionCommands
  & ProgramCompletionCommands
  & SigningCompletionCommands
  & ProjectTemplateCompletion
  & ProjectVisitCompletion
  & ProjectMoveCompletion
  & PromptCompletionCommands;
export type LocalCommandName = keyof LocalCompletions;
type FencedLocalCommand = {
  [K in LocalCommandName]: { name: K; input: LocalCompletions[K]["input"] };
}[LocalCommandName];
export type LocalCommand = {
  [K in LocalCommandName]: {
    name: K;
    input: Omit<LocalCompletions[K]["input"], "key" | "expectedSeq">;
  };
}[LocalCommandName];
export type LocalCommandResult<C extends LocalCommand> =
  LocalCompletions[C["name"]]["result"];

export function matchesLocalCommand(
  method: string,
  name: LocalCommandName,
): boolean {
  if (name === "prefs.completeSet") return method === "prefs.set";
  if (name === "frecency.completeBump") return method === "frecency.bump";
  return method === name;
}

// The store's public port preserves the writer error name, including errors
// caused by failure to apply already-committed facts. Neither permits replay.
export function unknownReceiptWrite(error: unknown): boolean {
  return error instanceof Error && error.name === "WriterUnavailable";
}

type RequestReads = Pick<
  Requests,
  "windowInfo" | "get" | "inFlight" | "activeCount"
>;
type RequestStore = Pick<
  DurableStore<ApplicationWrite, { requests: RequestReads }>,
  "read" | "execute"
>;

function receiptKey(
  { principal, client_id, intent_key }: ReceiptKey,
): ReceiptKey {
  return { principal, client_id, intent_key };
}

/** Borrows the application's single durable store. Reads see acknowledged WAL
 * state; standalone writes resolve after acknowledgement, with no fallback.
 * An effect and its terminal receipt must use a composed writer command instead. */
export class DurableRequestRepository {
  readonly #store: RequestStore;

  constructor(store: RequestStore) {
    this.#store = store;
  }

  windowInfo(id: string) {
    return this.#store.read.requests.windowInfo(id);
  }

  get(key: ReceiptKey) {
    return this.#store.read.requests.get(key);
  }

  inFlight(after: ReceiptKey | undefined, limit: number) {
    return this.#store.read.requests.inFlight(after, limit);
  }

  activeCount(principal: string, durableOnly = false) {
    return this.#store.read.requests.activeCount(principal, durableOnly);
  }

  async window(now: number, durationMs: number) {
    return (await this.#store.execute({
      name: "requests.window",
      input: { now, durationMs },
    })).value;
  }

  async admit(
    record: Readonly<RequestRecord>,
    issuedWindow?: RequestWriteCommands["requests.admit"]["input"][
      "issuedWindow"
    ],
  ) {
    return (await this.#store.execute({
      name: "requests.admit",
      input: { record, issuedWindow },
    })).value;
  }

  async transition(
    key: Readonly<ReceiptKey>,
    expectedSeq: number,
    patch: RequestWriteCommands["requests.transition"]["input"]["patch"],
  ) {
    return (await this.#store.execute({
      name: "requests.transition",
      input: { key: receiptKey(key), expectedSeq, patch },
    })).value;
  }

  async complete<C extends LocalCommand>(
    command: C,
    key: ReceiptKey,
    expectedSeq: number,
  ): Promise<LocalCommandResult<C>> {
    // A generic union loses the name/input correlation when the shared
    // coordinator-owned fence is added. Only those two fields are added here.
    const fenced = {
      name: command.name,
      input: { ...command.input, key: receiptKey(key), expectedSeq },
    } as FencedLocalCommand;
    return (await this.#store.execute(fenced)).value as LocalCommandResult<C>;
  }

  async sweep(now: number, limit: number) {
    return (await this.#store.execute({
      name: "requests.sweep",
      input: { now, limit },
    }, "catchup")).value;
  }
}
