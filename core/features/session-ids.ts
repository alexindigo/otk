// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreQueries, StoreWrite } from "@otk/store";
import { isSessionID } from "@otk/protocol";
import type { InstanceRuntime } from "../instances.ts";
import type {
  SessionReferenceGeneration,
  SessionReferenceUpgradeInput,
} from "./session-reference-commands.ts";

/** Boot-time transition, not a permission to infer ownership from a codec. */
export type SessionReferenceUpgrade = Readonly<{
  owner: string;
  kind: string;
  run(store: OtkDb, owner: InstanceRuntime): void | Promise<void>;
  runDurable?(ports: {
    queries: StoreQueries;
    authority: SessionReferenceGeneration;
    write(input: SessionReferenceUpgradeInput): Promise<unknown>;
  }, owner: InstanceRuntime): void | Promise<void>;
}>;

/** The startup lifetime is the authority the worker must recognize. */
export function referenceUpgradeAuthority(
  owner: InstanceRuntime,
): SessionReferenceGeneration | undefined {
  const { id, kind, upgradeOwner } = owner.descriptor;
  if (
    id !== "host" || upgradeOwner !== "host" ||
    kind !== "opencode-v1" && kind !== "opencode-v2-server"
  ) return;
  const publication = owner.publication();
  if (!publication.active()) return;
  return { instanceID: "host", kind, generation: publication.generation };
}

export const v1ReferenceMarker = "opencode-v1-session-ids";

export function sessionReferenceMarker(store: StoreQueries, name: string) {
  return store.get(
    "SELECT version FROM session_reference_upgrades WHERE name=?",
    name,
  );
}

export function sessionReferenceQueries(db: OtkDb["connection"]): StoreQueries {
  return {
    get: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
  };
}

export type ReferenceConversion = (value: string, field: string) => string;
type ReferenceLocation = (location: Record<string, unknown>) => boolean;

export function visitLayoutReferences(
  layout: Record<string, unknown>,
  convert: ReferenceConversion,
  location?: ReferenceLocation,
  diagnose?: (field: string) => void,
): boolean {
  if (layout.projectLocations === undefined) return false;
  if (!Array.isArray(layout.projectLocations)) {
    diagnose?.("prefs.shellLayout.projectLocations");
    return false;
  }
  let changed = false;
  for (const [i, row] of layout.projectLocations.entries()) {
    const field = `prefs.shellLayout.projectLocations[${i}].sessionID`;
    if (!row || typeof row !== "object" || typeof row.sessionID !== "string") {
      diagnose?.(field);
      continue;
    }
    if (location && !location(row)) continue;
    const next = convert(row.sessionID, field);
    if (next !== row.sessionID) {
      row.sessionID = next;
      changed = true;
    }
  }
  return changed;
}

function visitPermissionReference(
  value: Record<string, unknown>,
  field: string,
  convert: ReferenceConversion,
  diagnose?: (field: string) => void,
) {
  if (typeof value.sessionID !== "string") {
    diagnose?.(`${field}.sessionID`);
    return false;
  }
  const next = convert(value.sessionID, `${field}.sessionID`);
  if (next === value.sessionID) return false;
  value.sessionID = next;
  return true;
}

export function sessionReferenceObject(raw: unknown) {
  if (typeof raw !== "string") return;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

/** Read the base rewrite's allowlist, without granting ownership to any ID. */
export function collectSessionReferences(
  store: StoreQueries,
  collect: ReferenceConversion,
  location?: ReferenceLocation,
  includePermissionRequests = true,
): void {
  for (
    const { id } of store.all(
      "SELECT session AS id FROM task_sessions UNION SELECT session FROM session_seen UNION SELECT session FROM session_finishes UNION SELECT session FROM permission_auto UNION SELECT session FROM permission_activity UNION SELECT owner FROM permission_activity WHERE owner IS NOT NULL UNION SELECT session FROM permission_activity_family",
    )
  ) collect(String(id), "session-reference");
  if (includePermissionRequests) {
    for (
      const { request } of store.all("SELECT request FROM permission_activity")
    ) {
      const value = sessionReferenceObject(request);
      if (value) {
        visitPermissionReference(value, "permission_activity.request", collect);
      }
    }
  }
  const layout = sessionReferenceObject(
    store.get("SELECT value FROM prefs WHERE key='shellLayout'")?.value,
  );
  if (layout) visitLayoutReferences(layout, collect, location);
}

/** The historic unscoped reference tables describe the legacy host transition. */
export function createOpencodeV1Upgrade(
  legacy: (value: string) => string,
): SessionReferenceUpgrade {
  const upgrade = createSessionReferenceUpgrade(legacy);
  return {
    owner: "host",
    kind: "opencode-v1",
    run: (store) => upgrade(store),
    async runDurable({ queries, authority, write }, owner) {
      if (sessionReferenceMarker(queries, v1ReferenceMarker)) return;
      const publication = owner.publication();
      if (
        !publication.active() || publication.generation !== authority.generation
      ) return;
      await write({
        owner: authority,
        mapping: planOpencodeV1ReferenceMapping(queries, legacy),
      });
    },
  };
}

export function planOpencodeV1ReferenceMapping(
  queries: StoreQueries,
  legacy: (value: string) => string,
): readonly (readonly [string, string])[] {
  const mappings = new Map<string, string>();
  collectSessionReferences(queries, (id) => {
    const target = legacy(id);
    if (id !== target) mappings.set(id, target);
    return id;
  });
  return [...mappings];
}

interface UpgradeOptions {
  /** Provider transitions cannot infer browser-side server ownership from native IDs. */
  location?: ReferenceLocation;
  /** Independent native upgrades do not reuse the beta.1 marker. */
  name?: string;
  /** A proven provider transition must reject aliases, not merge identities. */
  collisions?: "merge" | "reject";
  /** Feature-owned metadata references join the same atomic transaction. */
  references?(
    store: OtkDb,
    convert: (value: string, field: string) => string,
  ): void;
  now?: () => number;
  diagnose?: (field: string) => void;
  /** Fault-injection boundary; runs inside the upgrade transaction. */
  checkpoint?: (table: string) => void;
}

/** Application-owned beta.1 reference upgrade. The native codec is injected. */
export function createSessionReferenceUpgrade(
  legacy: (value: string) => string,
  options: UpgradeOptions = {},
): (store: OtkDb, tx?: StoreWrite) => void {
  const diagnose = options.diagnose ??
    ((field) =>
      console.warn(`Session ID upgrade: retained unconvertible ${field}`));
  return (store, tx) => {
    if (tx === undefined) store.transaction(rewrite);
    else store.write(rewrite, tx);

    function rewrite(): void {
      const db = store.connection;
      const name = options.name ?? v1ReferenceMarker;
      if (sessionReferenceMarker(sessionReferenceQueries(db), name)) return;
      const conversions = new Map<string, string>();
      const sources = new Map<string, string>();
      const convert = (value: string, field: string): string => {
        let next = conversions.get(value);
        if (next === undefined) {
          next = legacy(value);
          const previous = sources.get(next);
          if (
            options.collisions === "reject" && previous !== undefined &&
            previous !== value
          ) {
            throw new Error(`Session reference upgrade collision at ${field}`);
          }
          sources.set(next, value);
          conversions.set(value, next);
        }
        if (!isSessionID(next)) diagnose(field);
        return next;
      };
      const json = (
        raw: string,
        field: string,
        change: (value: Record<string, unknown>) => boolean,
      ): string => {
        const value = sessionReferenceObject(raw);
        if (!value) {
          diagnose(field);
          return raw;
        }
        return change(value) ? JSON.stringify(value) : raw;
      };
      // Stage validated memberships first: UNIQUE must never choose a surviving task.
      db.exec(
        "CREATE TABLE session_ref_members (task TEXT NOT NULL, session TEXT PRIMARY KEY, position INTEGER NOT NULL)",
      );
      const member = db.prepare(
        "INSERT INTO session_ref_members VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET position=MIN(position,excluded.position)",
      );
      const owner = db.prepare(
        "SELECT task FROM session_ref_members WHERE session=?",
      );
      for (const row of db.prepare("SELECT * FROM task_sessions").all()) {
        const id = convert(String(row.session), "task_sessions.session");
        const previous = owner.get(id);
        if (previous && previous.task !== row.task) {
          throw new Error(
            `Conflicting task membership for ${id}: ${previous.task} and ${row.task}`,
          );
        }
        member.run(String(row.task), id, row.position);
      }
      db.exec(
        "DELETE FROM task_sessions; INSERT INTO task_sessions SELECT task,session,position FROM session_ref_members; DROP TABLE session_ref_members",
      );
      options.checkpoint?.("task_sessions");

      db.exec(
        "CREATE TABLE session_ref_seen (user TEXT NOT NULL, session TEXT NOT NULL, time INTEGER NOT NULL, terminal INTEGER NOT NULL, opened INTEGER NOT NULL, open_generation INTEGER NOT NULL, opened_at INTEGER, PRIMARY KEY(user,session))",
      );
      const seen = db.prepare(
        `INSERT INTO session_ref_seen VALUES(?,?,?,?,?,?,?) ON CONFLICT(user,session) DO UPDATE SET
         time=MAX(time,excluded.time),terminal=MAX(terminal,excluded.terminal),opened=MAX(opened,excluded.opened),open_generation=MAX(open_generation,excluded.open_generation),
         opened_at=COALESCE(MAX(opened_at,excluded.opened_at),opened_at,excluded.opened_at)`,
      );
      for (const row of db.prepare("SELECT * FROM session_seen").all()) {
        seen.run(
          String(row.user),
          convert(String(row.session), "session_seen.session"),
          row.time,
          row.terminal,
          row.opened,
          row.open_generation,
          row.opened_at,
        );
      }
      db.exec(
        "DELETE FROM session_seen; INSERT INTO session_seen(user,session,time,terminal,opened,open_generation,opened_at) SELECT user,session,time,terminal,opened,open_generation,opened_at FROM session_ref_seen; DROP TABLE session_ref_seen",
      );
      options.checkpoint?.("session_seen");

      db.exec(
        "CREATE TABLE session_ref_finishes (session TEXT PRIMARY KEY, time INTEGER NOT NULL, terminal INTEGER NOT NULL)",
      );
      const finishes = db.prepare(
        "INSERT INTO session_ref_finishes VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET time=MAX(time,excluded.time),terminal=MAX(terminal,excluded.terminal)",
      );
      for (const row of db.prepare("SELECT * FROM session_finishes").all()) {
        finishes.run(
          convert(String(row.session), "session_finishes.session"),
          row.time,
          row.terminal,
        );
      }
      db.exec(
        "DELETE FROM session_finishes; INSERT INTO session_finishes SELECT * FROM session_ref_finishes; DROP TABLE session_ref_finishes",
      );
      options.checkpoint?.("session_finishes");

      db.exec("CREATE TABLE session_ref_auto (session TEXT PRIMARY KEY)");
      const auto = db.prepare(
        "INSERT INTO session_ref_auto VALUES(?) ON CONFLICT DO NOTHING",
      );
      for (
        const row of db.prepare("SELECT session FROM permission_auto").all()
      ) auto.run(convert(String(row.session), "permission_auto.session"));
      db.exec(
        "DELETE FROM permission_auto; INSERT INTO permission_auto SELECT * FROM session_ref_auto; DROP TABLE session_ref_auto",
      );
      options.checkpoint?.("permission_auto");

      const activity = db.prepare(
        "UPDATE permission_activity SET session=?,owner=?,request=? WHERE id=?",
      );
      for (
        const row of db.prepare(
          "SELECT id,session,owner,request FROM permission_activity",
        ).all()
      ) {
        const field = `permission_activity.request[${row.id}]`;
        const request = json(
          String(row.request),
          field,
          (value) => visitPermissionReference(value, field, convert, diagnose),
        );
        activity.run(
          convert(String(row.session), "permission_activity.session"),
          row.owner === null
            ? null
            : convert(String(row.owner), "permission_activity.owner"),
          request,
          row.id,
        );
      }
      options.checkpoint?.("permission_activity");

      db.exec(
        "CREATE TABLE session_ref_family (session TEXT NOT NULL, activity INTEGER NOT NULL, PRIMARY KEY(session,activity))",
      );
      const family = db.prepare(
        "INSERT INTO session_ref_family VALUES(?,?) ON CONFLICT DO NOTHING",
      );
      for (
        const row of db.prepare("SELECT * FROM permission_activity_family")
          .all()
      ) {
        family.run(
          convert(String(row.session), "permission_activity_family.session"),
          row.activity,
        );
      }
      db.exec(
        "DELETE FROM permission_activity_family; INSERT INTO permission_activity_family SELECT * FROM session_ref_family; DROP TABLE session_ref_family",
      );
      options.checkpoint?.("permission_activity_family");

      const layout = db.prepare(
        "SELECT value FROM prefs WHERE key='shellLayout'",
      ).get();
      if (layout) {
        const value = json(
          String(layout.value),
          "prefs.shellLayout",
          (value) =>
            visitLayoutReferences(value, convert, options.location, diagnose),
        );
        if (value !== layout.value) {
          db.prepare("UPDATE prefs SET value=? WHERE key='shellLayout'").run(
            value,
          );
        }
      }
      options.checkpoint?.("prefs");
      options.references?.(store, convert);
      options.checkpoint?.("marker");
      db.prepare("INSERT INTO session_reference_upgrades VALUES(?,1,?)").run(
        name,
        (options.now ?? Date.now)(),
      );
    }
  };
}
