// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { key, MetadataChanges } from "./metadata.ts";
import { connectionReadQueries } from "./read-projections.ts";
export const seenMigrations: FeatureMigrations = {
  feature: "seen",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/seen/001.sql", import.meta.url),
  }, {
    version: 2,
    sql:
      "ALTER TABLE session_seen ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0;",
  }, {
    version: 3,
    sql:
      "ALTER TABLE session_seen ADD COLUMN opened INTEGER NOT NULL DEFAULT 0;",
  }, {
    version: 4,
    sql:
      "ALTER TABLE session_seen ADD COLUMN open_generation INTEGER NOT NULL DEFAULT 0;",
  }, {
    version: 5,
    sql:
      "CREATE TABLE session_run_seen (user TEXT NOT NULL,session TEXT NOT NULL,run TEXT NOT NULL,terminal INTEGER NOT NULL,PRIMARY KEY(user,session,run)) STRICT;",
  }, {
    version: 6,
    sql: "ALTER TABLE session_seen ADD COLUMN opened_at INTEGER;",
  }, {
    version: 7,
    sql:
      "CREATE TABLE session_open_upgrade (done INTEGER PRIMARY KEY CHECK(done=1)) STRICT;",
  }],
};
export interface SeenChange {
  user: string;
  session: string;
  time: number;
  terminal?: number;
  opened?: boolean;
  openedAt?: number;
  runID?: string;
}
export class Seen extends MetadataChanges<SeenChange> {
  protected override changeKey(value: SeenChange): string {
    return JSON.stringify([value.user, value.session]);
  }
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(
    source: OtkDb | StoreQueries,
    readonly now: () => number = Date.now,
  ) {
    const writer = source instanceof OtkDb ? source : undefined;
    super(writer);
    this.#writer = writer;
    this.#queries = writer
      ? connectionReadQueries(writer.connection)
      : source as StoreQueries;
  }
  get db(): OtkDb {
    if (!this.#writer) throw new Error("Use the durable worker to write Seen");
    return this.#writer;
  }
  pendingChanges(tx: StoreWrite): SeenChange[] {
    return this.pendingMetadata(tx);
  }
  publishCommitted(change: SeenChange): void {
    if (this.#writer) {
      throw new Error("Direct Seen publishes in its transaction");
    }
    this.changed(change);
  }
  /** D103 startup upgrade, before the inbox reads its initial marks. */
  upgradeOpened(
    user: string,
    anchors: () => readonly string[],
    tx?: StoreWrite,
  ): void {
    if (
      this.db.connection.prepare("SELECT 1 FROM session_open_upgrade").get()
    ) {
      return;
    }
    this.db.write(() => {
      const first = this.db.connection.prepare(
        "INSERT INTO session_open_upgrade VALUES(1) ON CONFLICT DO NOTHING RETURNING done",
      ).get();
      if (!first) return;
      this.db.connection.prepare(
        `INSERT INTO session_seen (user,session,time,opened)
         SELECT ?,value,0,1 FROM json_each(?) WHERE true
         ON CONFLICT(user,session) DO UPDATE SET opened=1
         WHERE opened=0 AND open_generation=0`,
      ).run(key(user), JSON.stringify(anchors()));
    }, tx);
  }
  time(user: string, session: string): number {
    return Number(
      this.#queries.get(
        "SELECT time FROM session_seen WHERE user=? AND session=?",
        key(user),
        key(session),
      )?.time ?? 0,
    );
  }
  list(user: string): Record<string, number> {
    return Object.fromEntries(
      this.#queries.all(
        "SELECT session,time FROM session_seen WHERE user=?",
        key(user),
      ).map((r) => [String(r.session), Number(r.time)]),
    );
  }
  mark(user: string, session: string, tx?: StoreWrite): number {
    return this.db.write((scope) => {
      const row = this.db.connection.prepare(
        "INSERT INTO session_seen(user,session,time) VALUES(?,?,?) ON CONFLICT(user,session) DO UPDATE SET time=MAX(time,excluded.time) RETURNING time",
      ).get(key(user), key(session), this.now())!;
      const time = Number(row.time);
      this.changed({ user, session, time }, scope);
      return time;
    }, tx);
  }
  /** Acknowledge only the provider terminal that was actually displayed. */
  acknowledge(
    user: string,
    session: string,
    terminal: number,
    tx?: StoreWrite,
    runID?: string,
  ): number {
    if (!Number.isSafeInteger(terminal) || terminal < 0) {
      throw new TypeError("Invalid terminal token");
    }
    return this.db.write((scope) => {
      if (runID) {
        this.db.connection.prepare(
          "INSERT INTO session_run_seen(user,session,run,terminal) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        )
          .run(key(user), key(session), key(runID), terminal);
        this.changed({ user, session, time: terminal, terminal, runID }, scope);
        return terminal;
      }
      const row = this.db.connection.prepare(
        "INSERT INTO session_seen(user,session,time,terminal) VALUES(?,?,0,?) ON CONFLICT(user,session) DO UPDATE SET terminal=MAX(terminal,excluded.terminal) RETURNING terminal,opened,opened_at",
      ).get(key(user), key(session), terminal)!;
      const time = Number(row.terminal);
      this.changed({
        user,
        session,
        time,
        terminal: time,
        opened: !!row.opened,
        ...(row.opened_at === null ? {} : { openedAt: Number(row.opened_at) }),
      }, scope);
      return time;
    }, tx);
  }
  /** D76: explicit retention is independent of terminal acknowledgement. */
  setOpened(
    user: string,
    session: string,
    opened: boolean,
    tx?: StoreWrite,
  ): void {
    this.db.write((scope) => {
      const row = this.db.connection.prepare(
        `INSERT INTO session_seen(user,session,time,opened,open_generation,opened_at)
         VALUES(?,?,0,?,1,?) ON CONFLICT(user,session) DO UPDATE SET
         opened_at=CASE WHEN opened=1 AND excluded.opened=1 THEN opened_at ELSE excluded.opened_at END,
         opened=excluded.opened,open_generation=open_generation+1 RETURNING terminal,opened_at`,
      ).get(
        key(user),
        key(session),
        Number(opened),
        opened ? this.now() : null,
      );
      if (!row) return;
      const time = Number(row.terminal);
      this.changed({
        user,
        session,
        time,
        terminal: time,
        opened,
        ...(row.opened_at === null ? {} : { openedAt: Number(row.opened_at) }),
      }, scope);
    }, tx);
  }
  /** Capture retention independently of any run acknowledgement. Legacy opens
   * at generation zero remain real opens. An explicit re-open advances the
   * generation even if the flag was already set. */
  openGeneration(user: string, session: string): number | undefined {
    const row = this.#queries.get(
      "SELECT open_generation FROM session_seen WHERE user=? AND session=? AND opened=1",
      key(user),
      key(session),
    );
    return row ? Number(row.open_generation) : undefined;
  }
  explicitlyClosed(user: string, session: string): boolean {
    return !!this.#queries.get(
      "SELECT 1 FROM session_seen WHERE user=? AND session=? AND opened=0 AND open_generation>0",
      key(user),
      key(session),
    );
  }
  openedAmong(user: string, sessions: readonly string[]): string[] {
    if (!sessions.length) return [];
    return this.#queries.all(
      "SELECT session FROM session_seen WHERE user=? AND opened=1 AND session IN (SELECT value FROM json_each(?))",
      key(user),
      JSON.stringify(sessions.map(key)),
    ).map((r) => String(r.session));
  }
  acknowledgeMany(
    user: string,
    entries: readonly { session: string; terminal: number; runID?: string }[],
    tx?: StoreWrite,
  ): number[] {
    return this.db.write(
      (scope) =>
        entries.map(({ session, terminal, runID }) =>
          this.acknowledge(user, session, terminal, scope, runID)
        ),
      tx,
    );
  }
  /** Bridge a native-proven terminal token without creating a new Seen event.
   * A token already accounted for by any run cannot acknowledge another run. */
  bindLegacyTerminal(
    session: string,
    terminal: number,
    runID: string,
    tx?: StoreWrite,
  ): void {
    if (!Number.isSafeInteger(terminal) || terminal <= 0) return;
    const args = [key(session), terminal, key(runID)] as const;
    const candidates = `FROM session_seen AS legacy
      WHERE legacy.session=? AND legacy.terminal=?
      AND NOT EXISTS (
        SELECT 1 FROM session_run_seen AS bound
        WHERE bound.user=legacy.user AND bound.session=legacy.session
        AND (bound.terminal=legacy.terminal OR bound.run=?)
      )`;
    if (
      !this.db.connection.prepare(`SELECT 1 ${candidates} LIMIT 1`).get(
        ...args,
      )
    ) return;
    this.db.write(() => {
      this.db.connection.prepare(
        `INSERT INTO session_run_seen(user,session,run,terminal)
         SELECT legacy.user,legacy.session,?,legacy.terminal ${candidates}`,
      ).run(args[2], ...args);
    }, tx);
  }
  runTerminal(user: string, session: string, runID: string): number {
    return Number(
      this.#queries.get(
        "SELECT terminal FROM session_run_seen WHERE user=? AND session=? AND run=?",
        key(user),
        key(session),
        key(runID),
      )?.terminal ?? 0,
    );
  }
  tokens(): SeenChange[] {
    return this.#queries.all(
      "SELECT user,session,terminal,opened,opened_at FROM session_seen",
    ).map((row) => ({
      user: String(row.user),
      session: String(row.session),
      time: Number(row.terminal),
      ...(row.opened ? { opened: true } : {}),
      ...(row.opened_at === null ? {} : { openedAt: Number(row.opened_at) }),
    }));
  }
  all(): { user: string; session: string; time: number }[] {
    return this.#queries.all(
      "SELECT user,session,time FROM session_seen",
    ).map((row) => ({
      user: String(row.user),
      session: String(row.session),
      time: Number(row.time),
    }));
  }
}
