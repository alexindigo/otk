// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const promptOutboxMigrations: FeatureMigrations = {
  feature: "prompt-outbox",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/prompt-outbox/001.sql", import.meta.url),
  }],
};

type ActiveState = "queued" | "forwarding" | "uncertain" | "rejected";
export type OutboxState = ActiveState | "forwarded" | "recalled";
export interface OutboxInput {
  sessionID: string;
  messageID: string;
  intent: "queue" | "steer";
  createdAt: number;
  payload: string;
  fingerprint: string;
}
export interface OutboxRecord extends OutboxInput {
  state: ActiveState;
  reason: string | null;
}

/** Owns queued input and its insertion order. The caller owns payload encoding,
 * dispatch policy, and server-session ownership. Terminal identities suppress a
 * replayed handoff but retain no input bytes. */
export class PromptOutbox {
  constructor(readonly db: OtkDb) {}

  active(sessionID: string): OutboxRecord[] {
    return this.db.connection.prepare(`
      SELECT session_id AS sessionID, message_id AS messageID,
        intent, created_at AS createdAt, fingerprint, payload, state, reason
      FROM prompt_outbox WHERE session_id=? AND payload IS NOT NULL
      ORDER BY position
    `).all(sessionID) as unknown as OutboxRecord[];
  }

  sessions(): string[] {
    return this.db.connection.prepare(
      "SELECT DISTINCT session_id FROM prompt_outbox WHERE payload IS NOT NULL",
    ).all().map((row) => String(row.session_id));
  }

  enqueue(input: OutboxInput, tx?: StoreWrite): OutboxState | undefined {
    return this.db.write(() => {
      const existing = this.db.connection.prepare(
        "SELECT state, fingerprint FROM prompt_outbox WHERE session_id=? AND message_id=?",
      ).get(input.sessionID, input.messageID);
      if (existing) {
        return existing.fingerprint === input.fingerprint
          ? existing.state as OutboxState
          : undefined;
      }
      this.db.connection.prepare(`
        INSERT INTO prompt_outbox(session_id,message_id,intent,created_at,fingerprint,payload,state)
        VALUES(?,?,?,?,?,?,'queued')
      `).run(
        input.sessionID,
        input.messageID,
        input.intent,
        input.createdAt,
        input.fingerprint,
        input.payload,
      );
      return "queued";
    }, tx);
  }

  change(
    sessionID: string,
    messageID: string,
    from: ActiveState,
    to: Exclude<OutboxState, "recalled">,
    tx?: StoreWrite,
    reason?: string,
  ): boolean {
    return this.db.write(() =>
      !!this.db.connection.prepare(`
        UPDATE prompt_outbox SET state=?, reason=?, payload=CASE WHEN ?='forwarded' THEN NULL ELSE payload END
        WHERE session_id=? AND message_id=? AND state=?
      `).run(to, reason ?? null, to, sessionID, messageID, from).changes, tx);
  }

  recall(sessionID: string, messageID: string, tx?: StoreWrite): boolean {
    return this.db.write(() =>
      !!this.db.connection.prepare(`
        UPDATE prompt_outbox SET state='recalled', payload=NULL, reason=NULL
        WHERE session_id=? AND message_id=? AND state IN ('queued', 'uncertain', 'rejected')
      `).run(sessionID, messageID).changes, tx);
  }

  recoverInterrupted(): void {
    this.db.write(() => {
      this.db.connection.prepare(
        "UPDATE prompt_outbox SET state='uncertain' WHERE state='forwarding' AND payload IS NOT NULL",
      ).run();
    });
  }
}
