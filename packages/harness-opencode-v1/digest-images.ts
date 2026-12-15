// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import type {
  ImageFact,
  ImagesListInput,
  ImagesListResult,
} from "@otk/contract";

type ImageSource = "attached" | "tool";
export type DigestImageFact =
  & Omit<ImageFact, "message" | "part" | "source" | "created">
  & {
    partID: string;
    source: ImageSource;
  };
type TaskImageItem = DigestImageFact & { messageID: string; created: number };
type TaskImageCursor = [sequence: number, messageID: string, partID: string];
type TaskImagePageInput = Pick<ImagesListInput, "limit" | "filter"> & {
  id: string;
  before?: TaskImageCursor;
  source: ImageSource;
};
type TaskImagePage =
  & Pick<ImagesListResult, "count" | "complete" | "unsupported">
  & {
    id: string;
    items: TaskImageItem[];
    next?: TaskImageCursor;
  };

/** Only the native digest owner calls these methods, inside its own transactions. */
export class DigestImages {
  constructor(
    private readonly sql: Pick<DatabaseSync, "prepare">,
    private readonly table: "opcv1_transcript_image",
  ) {}

  remove(session: string, messages?: readonly string[]) {
    if (messages) {
      this.sql.prepare(
        `DELETE FROM ${this.table} WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))`,
      )
        .run(session, JSON.stringify(messages));
    } else {
      this.sql.prepare(`DELETE FROM ${this.table} WHERE session_id=?`).run(
        session,
      );
    }
  }

  replace(
    session: string,
    generation: number,
    rows: readonly {
      id: string;
      seq: number;
      created: number;
      images?: readonly DigestImageFact[];
    }[],
  ) {
    if (!rows.length) return;
    this.remove(session, rows.map((row) => row.id));
    const put = this.sql.prepare(`INSERT INTO ${this.table}
      (session_id,message_id,part_key,seq,source,name,mime,size,path,tool,agent,text,created,generation)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const row of rows) {
      for (const image of row.images ?? []) {
        put.run(
          session,
          row.id,
          image.partID,
          row.seq,
          image.source,
          image.name,
          image.mime,
          image.size ?? null,
          image.path ?? null,
          image.tool ?? null,
          image.agent ?? null,
          image.text ?? null,
          row.created,
          generation,
        );
      }
    }
  }

  page(input: TaskImagePageInput, complete: boolean): TaskImagePage {
    const { id, before, source, filter, limit } = input;
    const where = `FROM ${this.table} WHERE session_id=? AND source=?${
      filter ? " AND instr(lower(name),lower(?))>0" : ""
    }`;
    const scope = filter ? [id, source, filter] : [id, source];
    const count = Number(
      this.sql.prepare(`SELECT count(*) AS n ${where}`).get(...scope)?.n,
    );
    const rows = this.sql.prepare(
      `SELECT * ${where}${
        before ? " AND (seq,message_id,part_key)<(?,?,?)" : ""
      }
      ORDER BY seq DESC,message_id DESC,part_key DESC LIMIT ?`,
    ).all(...scope, ...(before ?? []), limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows.at(-1);
    return {
      id,
      count,
      complete,
      items: rows.map((row) => ({
        messageID: String(row.message_id),
        partID: String(row.part_key),
        source,
        name: String(row.name),
        mime: String(row.mime),
        created: Number(row.created),
        ...(typeof row.size === "number" ? { size: row.size } : {}),
        ...(typeof row.path === "string" ? { path: row.path } : {}),
        ...(typeof row.tool === "string" ? { tool: row.tool } : {}),
        ...(typeof row.agent === "string" ? { agent: row.agent } : {}),
        ...(typeof row.text === "string" ? { text: row.text } : {}),
      })),
      ...(more && last
        ? {
          next: [
            Number(last.seq),
            String(last.message_id),
            String(last.part_key),
          ],
        }
        : {}),
    };
  }
}

export function imagePath(uri: string): string | undefined {
  if (uri.length > 4096 || /^(?:data|media):/i.test(uri)) return;
  if (/^(?:https?|file):\/\//i.test(uri) || !/^[a-z][a-z0-9+.-]*:/i.test(uri)) {
    return uri;
  }
}

export function imageName(name: unknown, fallback: string): string {
  return (typeof name === "string"
    ? name.split(/[\\/]/).at(-1)?.slice(0, 255)
    : undefined) || fallback;
}
