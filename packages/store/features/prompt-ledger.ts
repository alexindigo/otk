// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { PromptLedgerFiles } from "./prompt-ledger-files.ts";
import type { BranchScope } from "./saved-branches.ts";

/** The feature key predates the ledger; installed databases record it. */
export const promptLedgerMigrations: FeatureMigrations = {
  feature: "prompt-outbox",
  migrations: [1, 2, 3, 4, 5, 6].map((version) => ({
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

export interface PluginPromptOrigin {
  kind: "plugin";
  source: "builtin" | "user";
  pluginId: string;
  label: string;
}
export interface PeerPromptOrigin {
  kind: "peer";
  senderSessionID: string;
  label: string;
  messageKind: "message" | "handoff";
  idempotencyKey?: string;
}
export type StoredPromptOrigin = PluginPromptOrigin | PeerPromptOrigin;
export interface PluginPromptAutomation {
  expires: "if-not-deliverable";
  source: "builtin" | "user";
  pluginId: string;
  controlId: string;
  occurrenceKey: string;
  settledTerminal: number;
  policyRevision: number;
  controlRevision: number;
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
  /** Attribution and expiry are not part of the native payload/fingerprint. */
  origin?: StoredPromptOrigin;
  automation?: PluginPromptAutomation;
}
export interface LedgerRow<S extends StoredLedgerState = StoredLedgerState> {
  sessionID: string;
  messageID: string;
  intent: "queue" | "steer";
  kind: "prompt" | "command" | "shell";
  createdAt: number;
  fingerprint: string;
  /** Present while the ledger keeps the prompt's input. Automation accepted
   * after an uncertain handoff can already have released it. */
  payloadRef: string | null;
  state: S;
  branchScope: string | null;
  blockedBoundary: string | null;
  consentBoundary: string | null;
  linkedTo: string | null;
  origin?: StoredPromptOrigin;
  automation?: PluginPromptAutomation;
}

const columns = `
  session_id AS sessionID, message_id AS messageID, intent, kind,
  created_at AS createdAt, fingerprint, payload AS payloadRef, state,
  branch_scope AS branchScope, blocked_boundary AS blockedBoundary,
  consent_boundary AS consentBoundary, linked_to AS linkedTo,
  origin_json AS originJson, automation_json AS automationJson`;
const live =
  "(payload IS NOT NULL OR ((automation_json IS NOT NULL OR origin_json IS NOT NULL) AND phase = 'accepted'))";

function decode<S extends StoredLedgerState>(
  row: Record<string, unknown> | undefined,
): LedgerRow<S> | undefined {
  if (!row) return;
  const { originJson, automationJson, ...body } = row;
  return {
    ...body,
    state: parseJson(String(row.state)),
    ...(originJson ? { origin: parseJson(String(originJson)) } : {}),
    ...(automationJson
      ? { automation: parseJson(String(automationJson)) }
      : {}),
  } as LedgerRow<S>;
}

/** Owns ledger records and their payload files. The caller owns transitions
 * (the ledger state model), dispatch policy and native evidence. */
export class PromptLedgerStore<
  S extends StoredLedgerState = StoredLedgerState,
> {
  readonly #files: PromptLedgerFiles;

  constructor(readonly db: OtkDb) {
    this.#files = new PromptLedgerFiles(db.statePath);
  }

  /** Input custody and native-accepted automation awaiting promotion, in order. */
  live(sessionID: string): LedgerRow<S>[] {
    return this.db.connection.prepare(`
      SELECT ${columns} FROM prompt_ledger
      WHERE session_id=? AND ${live} ORDER BY position
    `).all(sessionID).map((row) => decode<S>(row)!);
  }

  get(sessionID: string, messageID: string): LedgerRow<S> | undefined {
    return decode<S>(
      this.db.connection.prepare(
        `SELECT ${columns} FROM prompt_ledger WHERE session_id=? AND message_id=?`,
      ).get(sessionID, messageID),
    );
  }

  /** Lightweight attribution survives native promotion and payload release. */
  originsByMessageIDs(ids: readonly string[]): Map<string, StoredPromptOrigin> {
    if (!ids.length) return new Map();
    return new Map(
      this.db.connection.prepare(`
      SELECT message_id,origin_json FROM prompt_ledger
      WHERE message_id IN (SELECT value FROM json_each(?)) AND origin_json IS NOT NULL
    `).all(JSON.stringify(ids)).map((row) => [
        String(row.message_id),
        parseJson(String(row.origin_json)) as StoredPromptOrigin,
      ]),
    );
  }

  automationRows(): LedgerRow<S>[] {
    return this.db.connection.prepare(`
      SELECT ${columns} FROM prompt_ledger WHERE automation_json IS NOT NULL ORDER BY position
    `).all().map((row) => decode<S>(row)!);
  }

  nonHumanRows(): LedgerRow<S>[] {
    return this.db.connection.prepare(`
      SELECT ${columns} FROM prompt_ledger
      WHERE automation_json IS NOT NULL OR origin_json IS NOT NULL ORDER BY position
    `).all().map((row) => decode<S>(row)!);
  }

  findPeerByIdempotency(
    sessionID: string,
    senderSessionID: string,
    idempotencyKey: string,
  ): LedgerRow<S> | undefined {
    return decode<S>(
      this.db.connection.prepare(`
      SELECT ${columns} FROM prompt_ledger
      WHERE session_id=? AND json_extract(origin_json,'$.kind')='peer'
        AND json_extract(origin_json,'$.senderSessionID')=?
        AND json_extract(origin_json,'$.idempotencyKey')=?
      ORDER BY position LIMIT 1
    `).get(sessionID, senderSessionID, idempotencyKey),
    );
  }

  /** Restart never replays a now-or-never intent. Native custody is untouched. */
  withdrawExpiredAutomationOnStartup(tx: StoreWrite): LedgerRow<S>[] {
    return this.db.write(() => {
      const rows = this.automationRows().filter(({ state }) =>
        state.phase === "admitted" || state.phase === "waiting"
      );
      for (const row of rows) {
        this.apply(
          row,
          { phase: "withdrawn", by: "expired" } as unknown as S,
          { release: true },
          tx,
        );
      }
      return rows.map((row) => this.get(row.sessionID, row.messageID)!);
    }, tx);
  }

  /** The intent an explicit Send again created from this one, if any. */
  successor(sessionID: string, messageID: string): string | undefined {
    const row = this.db.connection.prepare(
      "SELECT message_id FROM prompt_ledger WHERE session_id=? AND linked_to=?",
    ).get(sessionID, messageID);
    return row ? String(row.message_id) : undefined;
  }

  sessions(): string[] {
    return this.db.connection.prepare(
      `SELECT DISTINCT session_id FROM prompt_ledger WHERE ${live}`,
    ).all().map((row) => String(row.session_id));
  }

  readPayload(row: Pick<LedgerRow, "payloadRef">): string {
    if (!row.payloadRef) {
      throw new Error("The ledger no longer holds this input");
    }
    return this.#files.read(row.payloadRef);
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
              branch_scope=?, blocked_boundary=NULL, consent_boundary=?, linked_to=NULL,
              origin_json=?, automation_json=?
            WHERE session_id=? AND message_id=?
          `).run(
            input.intent,
            input.kind ?? "prompt",
            input.createdAt,
            input.fingerprint,
            this.#files.write(input.payload),
            JSON.stringify(admitted),
            input.branchScope ? JSON.stringify(input.branchScope) : null,
            input.consentBoundary ?? null,
            input.origin ? JSON.stringify(input.origin) : null,
            input.automation ? JSON.stringify(input.automation) : null,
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
        INSERT INTO prompt_ledger(session_id,message_id,intent,kind,created_at,fingerprint,payload,phase,state,branch_scope,consent_boundary,linked_to,origin_json,automation_json)
        VALUES(?,?,?,?,?,?,?,'admitted',?,?,?,?,?,?)
      `).run(
        input.sessionID,
        input.messageID,
        input.intent,
        input.kind ?? "prompt",
        input.createdAt,
        input.fingerprint,
        this.#files.write(input.payload),
        JSON.stringify(admitted),
        input.branchScope ? JSON.stringify(input.branchScope) : null,
        input.consentBoundary ?? null,
        input.linkedTo ?? null,
        input.origin ? JSON.stringify(input.origin) : null,
        input.automation ? JSON.stringify(input.automation) : null,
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
      if (changed && reference) {
        this.db.afterCommit(scope, () => this.#files.remove(reference));
      }
      return changed;
    }, tx);
  }

  /** A restart cannot know whether an in-flight handoff reached native. */
  recoverInterrupted(tx?: StoreWrite): LedgerRow<S>[] {
    return this.db.write((tx) => {
      this.db.connection.prepare(`
        UPDATE prompt_ledger SET phase='unknown',
          state=json_object('phase','unknown','evidence','handoff-interrupted')
        WHERE phase='handed' AND json_extract(state,'$.evidence')='in-flight'
      `).run();
      const uncertain = this.nonHumanRows().filter(({ state, payloadRef }) =>
        state.phase === "unknown" && payloadRef
      );
      for (const row of uncertain) {
        this.apply(row, row.state, { release: true }, tx);
      }
      // Files written before a rolled-back commit, or left after a final
      // commit, are not custody. The same write lock fences admission and GC.
      const live = this.db.connection.prepare(
        "SELECT payload FROM prompt_ledger WHERE payload IS NOT NULL",
      ).all();
      this.#files.collect(new Set(live.map((row) => String(row.payload))));
      return uncertain;
    }, tx);
  }
}
