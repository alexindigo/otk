// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import type { ClaudeHistory } from "./history.ts";
import { decodeID, encodeID } from "./ids.ts";
import { type ClaudeStore, noFolder, type SessionFunctions } from "./store.ts";

/** The native ID of a session a person can act on; subagents are not. */
export function actionTarget(id: SessionID): string {
  const { session, agent } = decodeID(id);
  if (agent === undefined) return session;
  throw new AdapterFailure(
    "unsupported",
    "A subagent belongs to the session that started it.",
  );
}

/** Changes to stored sessions, made by the SDK in Claude Code's own files. */
export class SessionActions {
  constructor(
    private readonly store: ClaudeStore,
    private readonly history: ClaudeHistory,
    private readonly sdk: SessionFunctions,
  ) {}

  async #options(session: string, signal: AbortSignal) {
    // The file can have moved or gone since it was last seen.
    await this.store.scan(signal, [session]);
    const { project } = await this.store.key(session, signal);
    return {
      dir: noFolder,
      sessionStore: this.store.sessionStore(project, signal),
    };
  }

  async rename(id: SessionID, title: string, signal: AbortSignal) {
    const session = actionTarget(id);
    await this.sdk.renameSession(
      session,
      title,
      await this.#options(session, signal),
    );
  }

  async remove(id: SessionID, signal: AbortSignal) {
    const session = actionTarget(id);
    await this.sdk.deleteSession(session, await this.#options(session, signal));
  }

  /** `through` is the last message the fork keeps, with its tool results. */
  async fork(id: SessionID, through: string | undefined, signal: AbortSignal) {
    const session = actionTarget(id);
    let upToMessageId: string | undefined;
    if (through !== undefined) {
      const conversation = await this.history.conversation(id, signal);
      upToMessageId = conversation.boundary(through);
      if (!upToMessageId) {
        throw new AdapterFailure("params", "That message is not stored.");
      }
    }
    const { sessionId } = await this.sdk.forkSession(session, {
      ...await this.#options(session, signal),
      ...(upToMessageId && { upToMessageId }),
    });
    return encodeID(sessionId);
  }
}
