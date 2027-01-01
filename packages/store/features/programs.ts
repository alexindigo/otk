// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { key, MetadataChanges, validateKey } from "./metadata.ts";
import type { ComputeTargetsStore } from "./compute-targets.ts";
import type { ImageRootGrantsStore } from "./image-roots.ts";
import type { SigningStore } from "./signing.ts";

export const programsMigrations: FeatureMigrations = {
  feature: "programs",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/programs/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/programs/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/programs/003.sql", import.meta.url),
  }, {
    version: 4,
    sql: new URL("./migrations/programs/004.sql", import.meta.url),
  }, {
    version: 5,
    sql: new URL("./migrations/programs/005.sql", import.meta.url),
  }, {
    version: 6,
    sql: new URL("./migrations/programs/006.sql", import.meta.url),
  }],
};

type Scope = { kind: "program" | "project" | "other"; id: string };
type Setting =
  | { mode: "inherit" }
  | { mode: "host"; template?: string }
  | { mode: "container"; template: string };

export type ContainerPathOverride = Readonly<{
  field: "mounts" | "shared" | "readonly";
  path: string;
  op: "add" | "remove";
}>;
export type ContainerPathTarget = { instance: string } | { scope: Scope };

function pathLocation(target: ContainerPathTarget) {
  return "instance" in target
    ? {
      table: "container_paths",
      columns: "instance",
      where: "instance=?",
      keys: [key(target.instance)],
    }
    : {
      table: "container_path_defaults",
      columns: "scope_kind,scope_id",
      where: "scope_kind=? AND scope_id=?",
      keys: [target.scope.kind, key(target.scope.id)],
    };
}

/** Paths for one container instance, or defaults waiting for a new instance. */
export class ContainerPathsStore {
  constructor(readonly db: OtkDb, readonly clock = Date.now) {}

  list(target: ContainerPathTarget): ContainerPathOverride[] {
    const { table, where, keys } = pathLocation(target);
    return this.db.connection.prepare(
      `SELECT field,path,op FROM ${table} WHERE ${where} ORDER BY rowid`,
    ).all(...keys).map(({ field, path, op }) =>
      ({ field, path, op }) as ContainerPathOverride
    );
  }

  replace(
    target: ContainerPathTarget,
    values: readonly ContainerPathOverride[],
    tx?: StoreWrite,
  ): void {
    this.db.write(() => {
      const { table, columns, where, keys } = pathLocation(target);
      this.db.connection.prepare(`DELETE FROM ${table} WHERE ${where}`).run(
        ...keys,
      );
      if (!values.length) return;
      const insert = this.db.connection.prepare(
        `INSERT INTO ${table}(${columns},field,path,op,updated) VALUES (${
          keys.map(() => "?").join(",")
        },?,?,?,?)`,
      );
      const updated = this.clock();
      for (const value of values) {
        insert.run(...keys, value.field, value.path, value.op, updated);
      }
    }, tx);
  }

  isMaterialized(instance: string): boolean {
    return this.db.connection.prepare(
      "SELECT 1 FROM container_path_materializations WHERE instance=?",
    ).get(key(instance)) !== undefined;
  }

  /** Defaults are consumed only when a new instance takes ownership. Even an
   * empty handover needs proof for recovery of its staged profile manifest. */
  materialize(
    scope: Scope,
    instance: string,
    values: readonly ContainerPathOverride[],
    tx?: StoreWrite,
  ): void {
    this.db.write((write) => {
      this.replace({ instance }, values, write);
      this.replace({ scope }, [], write);
      this.db.connection.prepare(
        "INSERT INTO container_path_materializations (instance) VALUES (?) ON CONFLICT(instance) DO NOTHING",
      ).run(key(instance));
    }, tx);
  }
}

/** Server-scoped choices. No membership, templates or running instances. */
export class ExecutionPolicyStore extends MetadataChanges<void> {
  constructor(readonly db: OtkDb, readonly clock = Date.now) {
    super(db);
  }
  execution(scope: Scope): Setting | undefined {
    const row = this.db.connection.prepare(
      "SELECT mode,template FROM execution_policy WHERE scope_kind=? AND scope_id=?",
    ).get(scope.kind, key(scope.id));
    if (!row || row.mode === "inherit") return undefined;
    if (row.mode === "container") {
      return { mode: "container", template: String(row.template) };
    }
    return row.template === null ? { mode: "host" } : {
      mode: "host",
      template: String(row.template),
    };
  }
  setExecution(scope: Scope, setting: Setting, tx?: StoreWrite): void {
    this.db.write((write) => {
      const id = key(scope.id);
      const result = setting.mode === "inherit"
        ? this.db.connection.prepare(
          "DELETE FROM execution_policy WHERE scope_kind=? AND scope_id=?",
        ).run(scope.kind, id)
        : this.db.connection.prepare(
          `INSERT INTO execution_policy(scope_kind,scope_id,mode,template,updated) VALUES (?,?,?,?,?)
          ON CONFLICT(scope_kind,scope_id) DO UPDATE SET mode=excluded.mode, template=excluded.template, updated=excluded.updated
          WHERE mode IS NOT excluded.mode OR template IS NOT excluded.template`,
        ).run(
          scope.kind,
          id,
          setting.mode,
          setting.template === undefined ? null : key(setting.template),
          this.clock(),
        );
      if (result.changes) this.changed(undefined, write);
    }, tx);
  }
  listExecution(): { scope: Scope; setting: Setting }[] {
    return this.db.connection.prepare(
      "SELECT scope_kind,scope_id,mode,template FROM execution_policy WHERE mode <> 'inherit' ORDER BY scope_kind,scope_id",
    ).all().map(({ scope_kind, scope_id, mode, template }) => ({
      scope: { kind: scope_kind as Scope["kind"], id: String(scope_id) },
      setting: mode === "container"
        ? { mode, template: String(template) }
        : template === null
        ? { mode: "host" }
        : { mode: "host", template: String(template) },
    }));
  }
}

interface ProgramRow {
  id: string;
  rank: number;
  name: string | null;
  owner: string | null;
  dismissed: boolean;
}
function nameOf(name: string): string {
  return validateKey(name.trim(), {
    maxLength: 80,
    blank: false,
    invalid: () => new Error("Program name must contain 1 to 80 characters"),
  });
}

/** Durable choices only; the application owns membership derivation. */
export class ProgramStore extends MetadataChanges<{ user: string }> {
  readonly policies: ExecutionPolicyStore;
  readonly paths: ContainerPathsStore;
  constructor(
    readonly db: OtkDb,
    private readonly signing?: SigningStore,
    private readonly targets?: ComputeTargetsStore,
    private readonly imageRoots?: ImageRootGrantsStore,
  ) {
    super(db);
    this.policies = new ExecutionPolicyStore(db);
    this.paths = new ContainerPathsStore(db);
  }
  container(
    program: string,
  ): { program: string; container: boolean; template: string } | undefined {
    const row = this.policies.execution({
      kind: program === "other" ? "other" : "program",
      id: program,
    });
    return row && row.mode !== "inherit" && row.template !== undefined
      ? {
        program,
        container: row.mode === "container",
        template: row.template,
      }
      : undefined;
  }
  setContainer(
    program: string,
    container: boolean,
    template: string,
    tx?: StoreWrite,
  ): void {
    this.policies.setExecution(
      {
        kind: program === "other" ? "other" : "program",
        id: program,
      },
      { mode: container ? "container" : "host", template },
      tx,
    );
  }
  protected override changeKey({ user }: { user: string }): string {
    return user;
  }
  list(user: string): ProgramRow[] {
    return this.db.connection.prepare(
      "SELECT id,rank,name,owner,dismissed FROM programs WHERE user=? ORDER BY rank",
    ).all(key(user)).map((r) => ({
      id: String(r.id),
      rank: Number(r.rank),
      name: r.name as string | null,
      owner: r.owner as string | null,
      dismissed: r.dismissed === 1,
    }));
  }
  /** An absent project has no explicit program choice. */
  members(user: string): Map<string, string> {
    return new Map(
      this.db.connection.prepare(
        "SELECT project,program FROM program_members WHERE user=?",
      ).all(key(user)).map((
        r,
      ) => [String(r.project), String(r.program)]),
    );
  }
  #insert(
    user: string,
    name: string | null,
    owner: string | null,
    tx: StoreWrite,
  ): string {
    const id = crypto.randomUUID();
    this.db.connection.prepare(
      "INSERT INTO programs(user,id,rank,name,owner) SELECT ?,?,COALESCE(MAX(rank)+1,0),?,? FROM programs WHERE user=?",
    ).run(key(user), id, name, owner, user);
    this.changed({ user }, tx);
    return id;
  }
  create(user: string, name: string, tx?: StoreWrite): string {
    return this.db.write(
      (scope) => this.#insert(user, nameOf(name), null, scope),
      tx,
    );
  }
  ensureAuto(user: string, owner: string, tx?: StoreWrite): string {
    return this.db.write((scope) => {
      const row = this.db.connection.prepare(
        "SELECT id FROM programs WHERE user=? AND owner=?",
      )
        .get(key(user), key(owner));
      return row ? String(row.id) : this.#insert(user, null, owner, scope);
    }, tx);
  }
  #active(user: string, id: string) {
    const row = this.db.connection.prepare(
      "SELECT owner FROM programs WHERE user=? AND id=? AND dismissed=0",
    ).get(key(user), key(id));
    if (!row) throw new Error("Unknown program");
    return row;
  }
  hasActive(user: string, id: string): boolean {
    return !!this.db.connection.prepare(
      "SELECT 1 FROM programs WHERE user=? AND id=? AND dismissed=0",
    ).get(key(user), key(id));
  }
  rename(user: string, id: string, name: string, tx?: StoreWrite): void {
    this.db.write((scope) => {
      this.#active(user, id);
      const value = nameOf(name);
      if (
        this.db.connection.prepare(
          "UPDATE programs SET name=? WHERE user=? AND id=? AND name IS NOT ?",
        ).run(value, user, id, value).changes
      ) this.changed({ user }, scope);
    }, tx);
  }
  #delete(user: string, id: string, dismiss: boolean, tx?: StoreWrite): void {
    this.db.write((scope) => {
      if ((this.#active(user, id).owner !== null) !== dismiss) {
        throw new Error("Unexpected program origin");
      }
      this.db.connection.prepare(
        dismiss
          ? "UPDATE programs SET dismissed=1 WHERE user=? AND id=?"
          : "DELETE FROM programs WHERE user=? AND id=?",
      ).run(user, id);
      this.db.connection.prepare(
        "DELETE FROM program_members WHERE user=? AND program=?",
      ).run(user, id);
      this.policies.setExecution(
        { kind: "program", id },
        { mode: "inherit" },
        scope,
      );
      this.signing?.setPolicy({ kind: "program", id }, undefined, scope);
      this.targets?.revokeAllForScope({ kind: "program", id }, scope);
      this.imageRoots?.revokeAllForScope("program", id, scope);
      if (!dismiss) this.#ranks(user, this.list(user).map((row) => row.id));
      this.changed({ user }, scope);
    }, tx);
  }
  remove(user: string, id: string, tx?: StoreWrite): void {
    this.#delete(user, id, false, tx);
  }
  dismiss(user: string, id: string, tx?: StoreWrite): void {
    this.#delete(user, id, true, tx);
  }
  #ranks(user: string, ids: string[]): void {
    const update = this.db.connection.prepare(
      "UPDATE programs SET rank=? WHERE user=? AND id=? AND rank<>?",
    );
    ids.forEach((id, rank) => update.run(rank, user, id, rank));
  }
  move(
    user: string,
    id: string,
    target: { before: string } | { after: string },
    tx?: StoreWrite,
  ): void {
    this.db.write((scope) => {
      const anchor = "before" in target ? target.before : target.after;
      if (id === anchor) {
        throw new Error("Cannot move a program relative to itself");
      }
      this.#active(user, id);
      this.#active(user, anchor);
      const ids = this.list(user).map((row) => row.id);
      const from = ids.indexOf(id);
      ids.splice(from, 1);
      const to = ids.indexOf(anchor) + ("after" in target ? 1 : 0);
      if (from === to) return;
      ids.splice(to, 0, id);
      this.#ranks(user, ids);
      this.changed({ user }, scope);
    }, tx);
  }
  assign(
    user: string,
    project: string,
    program: string,
    tx?: StoreWrite,
  ): void {
    this.db.write((scope) => {
      this.#active(user, program);
      if (
        this.db.connection.prepare(
          "INSERT INTO program_members(user,project,program) VALUES (?,?,?) ON CONFLICT(user,project) DO UPDATE SET program=excluded.program WHERE program IS NOT excluded.program",
        ).run(key(user), key(project), program).changes
      ) this.changed({ user }, scope);
    }, tx);
  }
  unassign(user: string, project: string, tx?: StoreWrite): void {
    this.forget(user, [project], tx);
  }
  forget(user: string, projects: readonly string[], tx?: StoreWrite): void {
    this.db.write((scope) => {
      const remove = this.db.connection.prepare(
        "DELETE FROM program_members WHERE user=? AND project=?",
      );
      let count = 0;
      for (const project of projects) {
        count += Number(remove.run(key(user), key(project)).changes);
      }
      if (count) this.changed({ user }, scope);
    }, tx);
  }
  auto(user: string): boolean {
    return this.db.connection.prepare(
      "SELECT auto FROM program_settings WHERE user=?",
    )
      .get(key(user))?.auto === 1;
  }
  setAuto(user: string, value: boolean, tx?: StoreWrite): void {
    this.db.write((scope) => {
      if (this.auto(user) === value) return;
      this.db.connection.prepare(
        "INSERT INTO program_settings VALUES (?,?) ON CONFLICT(user) DO UPDATE SET auto=excluded.auto",
      )
        .run(user, Number(value));
      this.changed({ user }, scope);
    }, tx);
  }
}
