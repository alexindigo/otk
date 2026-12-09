// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { PromptLedgerFiles } from "./prompt-ledger-files.ts";
import type { BranchScope } from "./saved-branches.ts";

/** The feature key predates the ledger; installed databases record it. */
export const promptLedgerMigrations: FeatureMigrations = {
  feature: "prompt-outbox",
  migrations: [1, 2, 3, 4].map((version) => ({
    version,
    sql: new URL(
      `./migrations/prompt-outbox/00${version}.sql`,
      import.meta.url,
    ),
  })),
};

/** A ledger state as stored. The protocol's state model owns its meaning;
 * the store only keeps it with its phase. */
export interface StoredLedgerState {
  readonly phase: string;
}

export interface LedgerInput {
  sessionID: string;
  messageID: string;
  intent: "queue" | "steer";
  kind?: "prompt" | "command" | "shell";
  createdAt: number;
  payload: string;
  fingerprint: string;
  branchScope?: BranchScope & { boundaryID?: string };
  consentBoundary?: string | null;
  afterRecall?: string;
  linkedTo?: string;
}
export interface LedgerRow<S extends StoredLedgerState = StoredLedgerState> {
  sessionID: string;
  messageID: string;
  intent: "queue" | "steer";
  kind: "prompt" | "command" | "shell";
  createdAt: number;
  fingerprint: string;
  /** Present while the ledger keeps the prompt's input. */
  payloadRef: string | null;
  state: S;
  branchScope: string | null;
  blockedBoundary: string | null;
  consentBoundary: string | null;
  linkedTo: string | null;
}

const columns = `
  session_id AS sessionID, message_id AS messageID, intent, kind,
  created_at AS createdAt, fingerprint, payload AS payloadRef, state,
  branch_scope AS branchScope, blocked_boundary AS blockedBoundary,
  consent_boundary AS consentBoundary, linked_to AS linkedTo`;

function decode<S extends StoredLedgerState>(
  row: Record<string, unknown> | undefined,
): LedgerRow<S> | undefined {
  if (!row) return;
  return { ...row, state: JSON.parse(String(row.state)) } as LedgerRow<S>;
}

/** Reads metadata and payloads from the same acknowledged serving view. */
export class PromptLedgerReads<
  S extends StoredLedgerState = StoredLedgerState,
> {
  protected readonly files: PromptLedgerFiles;

  constructor(private readonly queries: StoreQueries, statePath: string) {
    this.files = new PromptLedgerFiles(statePath);
  }

  /** Records that still hold input, in admission order. */
  live(sessionID: string): LedgerRow<S>[] {
    return this.queries.all(
      `
      SELECT ${columns} FROM prompt_ledger
      WHERE session_id=? AND payload IS NOT NULL ORDER BY position
    `,
      sessionID,
    ).map((row) => decode<S>(row)!);
  }

  get(sessionID: string, messageID: string): LedgerRow<S> | undefined {
    return decode<S>(
      this.queries.get(
        `SELECT ${columns} FROM prompt_ledger WHERE session_id=? AND message_id=?`,
        sessionID,
        messageID,
      ),
    );
  }

  /** The intent an explicit Send again created from this one, if any. */
  successor(sessionID: string, messageID: string): string | undefined {
    const row = this.queries.get(
      "SELECT message_id FROM prompt_ledger WHERE session_id=? AND linked_to=?",
      sessionID,
      messageID,
    );
    return row ? String(row.message_id) : undefined;
  }

  sessions(): string[] {
    return this.queries.all(
      "SELECT DISTINCT session_id FROM prompt_ledger WHERE payload IS NOT NULL",
    ).map((row) => String(row.session_id));
  }

  readPayload(row: Pick<LedgerRow, "payloadRef">): string {
    if (!row.payloadRef) {
      throw new Error("The ledger no longer holds this input");
    }
    return this.files.read(row.payloadRef);
  }
}

/** Owns ledger records and their payload files. The caller owns transitions,
 * dispatch policy and native evidence. */
export class PromptLedgerStore<
  S extends StoredLedgerState = StoredLedgerState,
> extends PromptLedgerReads<S> {
  constructor(readonly db: OtkDb) {
    super({
      all: (sql, ...params) => db.connection.prepare(sql).all(...params),
      get: (sql, ...params) => db.connection.prepare(sql).get(...params),
    }, db.statePath);
  }

  /** Admit an intent. The same identity with the same input returns its
   * current state; different input is refused (undefined). A recalled
   * identity may be re-admitted only by the Send that recalled it. */
  admit(input: LedgerInput, tx?: StoreWrite): S | undefined {
    return this.db.write(() => {
      const existing = this.get(input.sessionID, input.messageID);
      const admitted = { phase: "admitted" } as unknown as S;
      if (existing) {
        if (
          existing.state.phase === "withdrawn" &&
          input.afterRecall === existing.fingerprint &&
          input.fingerprint !== existing.fingerprint
        ) {
          this.db.connection.prepare(`
            UPDATE prompt_ledger SET position=(SELECT COALESCE(MAX(position),0)+1 FROM prompt_ledger),
              intent=?, kind=?, created_at=?, fingerprint=?, payload=?, phase='admitted', state=?,
              branch_scope=?, blocked_boundary=NULL, consent_boundary=?, linked_to=NULL
            WHERE session_id=? AND message_id=?
          `).run(
            input.intent,
            input.kind ?? "prompt",
            input.createdAt,
            input.fingerprint,
            this.files.write(input.payload),
            JSON.stringify(admitted),
            input.branchScope ? JSON.stringify(input.branchScope) : null,
            input.consentBoundary ?? null,
            input.sessionID,
            input.messageID,
          );
          return admitted;
        }
        return existing.fingerprint === input.fingerprint
          ? existing.state
          : undefined;
      }
      if (input.afterRecall !== undefined) return;
      this.db.connection.prepare(`
        INSERT INTO prompt_ledger(session_id,message_id,intent,kind,created_at,fingerprint,payload,phase,state,branch_scope,consent_boundary,linked_to)
        VALUES(?,?,?,?,?,?,?,'admitted',?,?,?,?)
      `).run(
        input.sessionID,
        input.messageID,
        input.intent,
        input.kind ?? "prompt",
        input.createdAt,
        input.fingerprint,
        this.files.write(input.payload),
        JSON.stringify(admitted),
        input.branchScope ? JSON.stringify(input.branchScope) : null,
        input.consentBoundary ?? null,
        input.linkedTo ?? null,
      );
      return admitted;
    }, tx);
  }

  /** Compare-and-set one record's state. `release` (decided by the state
   * model) drops the input after the commit. `bind` holds the record for
   * consent at a branch boundary; leaving that hold with `expect` keeps the
   * consented boundary for the next check. */
  apply(
    row: Pick<LedgerRow<S>, "sessionID" | "messageID" | "state">,
    next: S,
    change: { release: boolean; bind?: string; expect?: string },
    tx?: StoreWrite,
  ): boolean {
    return this.db.write((scope) => {
      const result = this.applyRetainingReleased(row, next, change, scope);
      if (result.released) {
        const reference = result.released;
        this.db.afterCommit(scope, () => this.files.remove(reference));
      }
      return result.changed;
    }, tx);
  }

  /** The worker returns the retired reference; only an acknowledged serving
   * projection advance permits unlinking it. */
  applyRetainingReleased(
    row: Pick<LedgerRow<S>, "sessionID" | "messageID" | "state">,
    next: S,
    change: { release: boolean; bind?: string; expect?: string },
    tx: StoreWrite,
  ): { changed: boolean; released?: string } {
    return this.db.write(() => {
      const { release } = change;
      const consent = change.bind !== undefined;
      const leavingConsent = change.expect !== undefined;
      const reference = release
        ? this.get(row.sessionID, row.messageID)?.payloadRef ?? null
        : null;
      const changed = !!this.db.connection.prepare(`
        UPDATE prompt_ledger SET phase=?, state=?,
          blocked_boundary=?,
          consent_boundary=CASE WHEN ? THEN blocked_boundary ELSE consent_boundary END,
          payload=CASE WHEN ? THEN NULL ELSE payload END
        WHERE session_id=? AND message_id=? AND state=?
          AND (? IS NULL OR blocked_boundary=?)
      `).run(
        next.phase,
        JSON.stringify(next),
        consent ? change.bind! : null,
        leavingConsent ? 1 : 0,
        release ? 1 : 0,
        row.sessionID,
        row.messageID,
        JSON.stringify(row.state),
        change.expect ?? null,
        change.expect ?? null,
      ).changes;
      return {
        changed,
        ...(changed && reference ? { released: reference } : {}),
      };
    }, tx);
  }

  /** A restart cannot know whether an in-flight handoff reached native. */
  recoverInterrupted(tx?: StoreWrite): void {
    this.db.write(() => {
      this.db.connection.prepare(`
        UPDATE prompt_ledger SET phase='unknown',
          state=json_object('phase','unknown','evidence','handoff-interrupted')
        WHERE phase='handed' AND json_extract(state,'$.evidence')='in-flight'
      `).run();
      // Files written before a rolled-back commit, or left after a final
      // commit, are not custody. The same write lock fences admission and GC.
      const live = this.db.connection.prepare(
        "SELECT payload FROM prompt_ledger WHERE payload IS NOT NULL",
      ).all();
      this.files.collect(new Set(live.map((row) => String(row.payload))));
    }, tx);
  }
}
