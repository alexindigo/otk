// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { MetadataChanges, ordered } from "./metadata.ts";
import { connectionReadQueries } from "./read-projections.ts";
export const projectTemplatesMigrations: FeatureMigrations = {
  feature: "project-templates",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/project-templates/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/project-templates/002.sql", import.meta.url),
  }],
};
/** Server-scoped settings; filesystem expansion belongs to the server feature. */
export type TemplateChange = {
  templates: string[];
};
export class ProjectTemplates extends MetadataChanges<TemplateChange> {
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(source: OtkDb | StoreQueries) {
    const writer = source instanceof OtkDb ? source : undefined;
    super(writer);
    this.#writer = writer;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }
  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to save templates");
    }
    return this.#writer;
  }
  pendingChanges(tx: StoreWrite): TemplateChange[] {
    return this.pendingMetadata(tx);
  }
  publishCommitted(change: TemplateChange): void {
    if (this.#writer) {
      throw new Error("Direct templates publish in their transaction");
    }
    this.changed(change);
  }
  list(): string[] {
    return this.#queries.all(
      "SELECT template FROM project_templates ORDER BY position",
    ).map((r) => String(r.template));
  }
  set(templates: string[], tx?: StoreWrite): string[] {
    return this.db.write((scope) => {
      ordered(templates);
      const previous = this.list();
      if (
        previous.length === templates.length &&
        previous.every((v, i) => v === templates[i])
      ) return previous;
      this.db.connection.exec("DELETE FROM project_templates");
      templates.forEach((template, i) =>
        this.db.connection.prepare("INSERT INTO project_templates VALUES(?,?)")
          .run(i, template)
      );
      this.changed({ templates: [...templates] }, scope);
      return this.list();
    }, tx);
  }
}
