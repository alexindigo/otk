// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { DatabaseSync } from "node:sqlite";
import { encodeBase64 } from "@std/encoding/base64";
import type {
  AttachmentReference,
  PromptHistoryFact,
  PromptPartFact,
  UploadedAttachmentFact,
} from "@otk/contract";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import type { AttachmentPolicy } from "./native-policies.ts";
import { MAX_UPLOAD_BYTES, uploadSize } from "./native-upload.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { readNativeFileMention } from "./native-file-mention.ts";
import {
  nativeFileIdentity,
  type NativeTranscriptSource,
  withNativeTranscriptDb,
} from "./native-transcript-position.ts";

type Row = Record<string, unknown>;
type HistoryDB = Pick<DatabaseSync, "prepare">;
type ReadHistorySQL = <T>(select: (db: HistoryDB) => T) => T | Promise<T>;
type HistoryInput = { source: NativeTranscriptSource; signal: AbortSignal };
type HistoryAttachmentRef = {
  messageID: AttachmentReference["message"];
  partID: AttachmentReference["part"];
};
type HistoryFile =
  & Required<
    Pick<PromptPartFact, "name" | "mime" | "size" | "messageID" | "partID">
  >
  & Pick<PromptPartFact, "mention">
  & { kind: "file"; source: "history" };
type HistoryAgent = Required<Pick<PromptPartFact, "name">> & { kind: "agent" };
type HistoryEntry = Pick<PromptHistoryFact, "input" | "time" | "messageID"> & {
  mode: "normal" | "shell";
  parts: (HistoryFile | HistoryAgent)[];
};
export type HistoryAttachment = {
  ref: HistoryAttachmentRef;
  part: UploadedAttachmentFact & { kind: "file"; source: "upload" };
};
interface HistoryReaderMembers {
  "history.list"(
    input: { directory?: string },
    signal: AbortSignal,
  ): Promise<HistoryEntry[]>;
  "history.entries"(
    input: { keys: { sessionID: string; messageID: string }[] },
    signal: AbortSignal,
  ): Promise<HistoryEntry[]>;
  "history.attachments"(
    input: { refs: HistoryAttachmentRef[] },
    signal: AbortSignal,
  ): Promise<HistoryAttachment[]>;
}
export interface HistoryReads {
  entry(
    id: string,
    message: string,
    signal: AbortSignal,
  ): Promise<HistoryEntry | undefined>;
  listHistory(signal: AbortSignal, directory?: string): Promise<HistoryEntry[]>;
  attachment(
    ref: HistoryAttachmentRef,
    signal: AbortSignal,
  ): Promise<HistoryAttachment["part"]>;
  attachments(
    refs: HistoryAttachmentRef[],
    signal: AbortSignal,
  ): Promise<HistoryAttachment[]>;
}
const SCAN_ROWS = 100;
const PROMPT_HISTORY_LIMIT = 50;
const fileJson = "CASE WHEN f.type='object' THEN f.value END";
const encoded = `json_extract(${fileJson},'$.data')`;
const inlineBytes =
  `(length(${encoded})/4*3 - CASE WHEN substr(${encoded},-2)='==' THEN 2 WHEN substr(${encoded},-1)='=' THEN 1 ELSE 0 END)`;
function rejected(message: string, code = "attachment.invalid"): never {
  throw new OperationFailure("rejected", code, undefined, { reason: message });
}

/** Native recall carries only file identities and agent mentions. */
export function sameHistory(
  previous: HistoryEntry | undefined,
  current: HistoryEntry,
): boolean {
  return previous !== undefined && previous.messageID === current.messageID &&
    previous.input === current.input &&
    previous.mode === current.mode &&
    previous.parts.length === current.parts.length &&
    previous.parts.every(function samePart(part, index) {
      const next = current.parts[index];
      if (part.kind === "agent") {
        return next.kind === "agent" && next.name === part.name;
      }
      return next.kind === "file" && next.messageID === part.messageID &&
        next.partID === part.partID;
    });
}
/** On-intent reads borrow the selected worker's proven, read-only native owner. */
export class HistoryReader {
  constructor(
    readonly database: () => HistoryDB,
    readonly policy: Pick<AttachmentPolicy, "maxrefs" | "maxbytes">,
    readonly yieldTurn: () => Promise<void> = () =>
      new Promise((resolve) => setTimeout(resolve, 0)),
  ) {}
  async list(
    signal?: AbortSignal,
    directory?: string,
  ): Promise<HistoryEntry[]> {
    return await HistoryReader.listFrom(
      (select) => select(this.database()),
      this.yieldTurn,
      signal,
      directory,
    );
  }
  static async listFrom(
    read: ReadHistorySQL,
    yieldTurn: () => Promise<void>,
    signal?: AbortSignal,
    directory?: string,
  ): Promise<HistoryEntry[]> {
    const selected: Row[] = [];
    let cursor: Row | undefined;
    while (selected.length < PROMPT_HISTORY_LIMIT) {
      signal?.throwIfAborted();
      const rows = await read((db) =>
        db.prepare(
          `SELECT m.id,m.session_id,m.time_created,m.type ${
            directory === undefined ? "" : ",s.directory"
          } FROM session_message m
        ${
            directory === undefined
              ? ""
              : "LEFT JOIN session_v2 s ON s.id=m.session_id"
          }
        WHERE 1
        ${cursor ? "AND (m.time_created,m.id)<(?,?)" : ""}
        ORDER BY m.time_created DESC,m.id DESC LIMIT ?`,
        ).all(
          ...(cursor ? [Number(cursor.time_created), String(cursor.id)] : []),
          SCAN_ROWS,
        )
      );
      for (const row of rows) {
        if (
          (row.type === "user" || row.type === "shell") &&
          (directory === undefined || row.directory === directory)
        ) selected.push(row);
        if (selected.length === PROMPT_HISTORY_LIMIT) break;
      }
      if (rows.length < SCAN_ROWS || selected.length >= PROMPT_HISTORY_LIMIT) {
        break;
      }
      cursor = rows.at(-1);
      await yieldTurn();
    }
    signal?.throwIfAborted();
    const result: HistoryEntry[] = [];
    for (
      const entry of await read((db) =>
        HistoryReader.#entries(db, selected, signal)
      )
    ) {
      if (!sameHistory(result.at(-1), entry)) result.push(entry);
    }
    return result;
  }
  entries(
    keys: { sessionID: string; messageID: string }[],
    signal?: AbortSignal,
  ): HistoryEntry[] {
    signal?.throwIfAborted();
    if (!keys.length) return [];
    if (keys.length > SCAN_ROWS) {
      throw new Error("History entry batch exceeds its row budget");
    }
    const rows = this.database().prepare(
      `SELECT m.id,m.session_id,m.time_created,m.type FROM json_each(?) wanted
      JOIN session_message m ON m.id=json_extract(wanted.value,'$.messageID') AND m.session_id=json_extract(wanted.value,'$.sessionID')
      WHERE m.type IN ('user','shell') ORDER BY wanted.key`,
    ).all(
      JSON.stringify(
        keys.map((key) => ({ ...key, sessionID: ids.decode(key.sessionID) })),
      ),
    );
    return HistoryReader.#entries(this.database(), rows, signal);
  }
  static #blobs(db: HistoryDB): boolean {
    return db.prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('blob','blob_ref')",
    ).get()?.n === 2;
  }
  static #entries(
    db: HistoryDB,
    selected: Row[],
    signal?: AbortSignal,
  ): HistoryEntry[] {
    if (!selected.length) return [];
    const input = JSON.stringify(selected);
    const messages = db.prepare(`SELECT m.id,m.type,m.time_created,
      json_extract(m.data,'$.text') AS text,json_extract(m.data,'$.command') AS command,
      CASE WHEN json_type(m.data,'$.agents')='array' THEN json_extract(m.data,'$.agents') END AS agents
      FROM json_each(?) wanted JOIN session_message m ON m.id=json_extract(wanted.value,'$.id')
      AND m.session_id=json_extract(wanted.value,'$.session_id') WHERE json_valid(m.data) ORDER BY wanted.key`)
      .all(input);
    const blobs = HistoryReader.#blobs(db);
    const files = db.prepare(`SELECT m.id, f.key AS ordinal,
       json_extract(${fileJson},'$.name') AS name,json_extract(${fileJson},'$.mime') AS mime,
       CASE WHEN json_type(${fileJson},'$.mention')='object' THEN json_extract(${fileJson},'$.mention') END AS mention,
      CASE WHEN ${encoded} IS NOT NULL THEN ${inlineBytes} ${
      blobs ? "ELSE b.bytes" : ""
    } END AS size
      FROM json_each(?) wanted JOIN session_message m ON m.id=json_extract(wanted.value,'$.id')
      AND m.session_id=json_extract(wanted.value,'$.session_id')
      JOIN json_each(CASE WHEN json_valid(m.data) THEN json_extract(m.data,'$.files') END) f
      ${
      blobs
        ? `LEFT JOIN blob_ref r ON r.session_id=m.session_id AND r.message_id=m.id AND r.hash=substr(json_extract(${fileJson},'$.uri'),7) LEFT JOIN blob b ON b.hash=r.hash`
        : ""
    }
      WHERE m.type='user' ORDER BY wanted.key,f.key`).all(input);
    signal?.throwIfAborted();
    return messages.flatMap((row): HistoryEntry[] => {
      const input = row.type === "shell" ? row.command : row.text;
      if (typeof input !== "string") return [];
      const selectedFiles = files.filter((file) => file.id === row.id);
      if (
        selectedFiles.some((file) =>
          typeof file.size !== "number" || !Number.isSafeInteger(file.size) ||
          file.size < 0 || typeof file.ordinal !== "number" ||
          !Number.isSafeInteger(file.ordinal) || file.ordinal < 0
        )
      ) return [];
      const parts: HistoryEntry["parts"] = row.type === "shell"
        ? []
        : selectedFiles.map(function historyFile(file) {
          const mention = readNativeFileMention({
            mention: typeof file.mention === "string"
              ? parseJson(file.mention)
              : undefined,
          });
          return {
            kind: "file" as const,
            source: "history" as const,
            messageID: String(row.id),
            partID: `file:${file.ordinal}`,
            name: typeof file.name === "string" && file.name
              ? file.name
              : "attachment",
            mime: typeof file.mime === "string" && file.mime
              ? file.mime
              : "application/octet-stream",
            size: Number(file.size),
            ...(mention ? { mention } : {}),
          };
        });
      if (row.type === "user" && typeof row.agents === "string") {
        const agents: unknown = parseJson(row.agents);
        if (Array.isArray(agents)) {
          for (const agent of agents) {
            if (
              agent && typeof agent === "object" &&
              typeof agent.name === "string"
            ) parts.push({ kind: "agent", name: agent.name });
          }
        }
      }
      return [{
        messageID: String(row.id),
        input,
        parts,
        mode: row.type === "shell" ? "shell" : "normal",
        time: Number(row.time_created),
      }];
    });
  }
  attachments(
    refs: HistoryAttachmentRef[],
    signal?: AbortSignal,
  ): HistoryAttachment[] {
    signal?.throwIfAborted();
    if (!refs.length) return [];
    if (
      refs.length > this.policy.maxrefs ||
      new Set(refs.map((ref) => JSON.stringify([ref.messageID, ref.partID])))
          .size !== refs.length ||
      refs.some((ref) => !/^file:(0|[1-9]\d*)$/.test(ref.partID))
    ) rejected("Invalid recalled attachment batch");
    const input = JSON.stringify(refs),
      db = this.database(),
      blobs = HistoryReader.#blobs(db);
    const joins =
      `FROM json_each(?) wanted JOIN session_message m ON m.id=json_extract(wanted.value,'$.messageID')
      JOIN json_each(CASE WHEN json_valid(m.data) THEN json_extract(m.data,'$.files') END) f
      ON f.key=CAST(substr(json_extract(wanted.value,'$.partID'),6) AS INTEGER)
      ${
        blobs
          ? `LEFT JOIN blob_ref r ON r.session_id=m.session_id AND r.message_id=m.id AND r.hash=substr(json_extract(${fileJson},'$.uri'),7) LEFT JOIN blob b ON b.hash=r.hash`
          : ""
      }
      WHERE m.type='user' ORDER BY wanted.key`;
    // All scalar facts for the complete batch precede the first selected byte read.
    const facts = db.prepare(`SELECT m.session_id,m.id,wanted.key AS position,
      json_extract(${fileJson},'$.name') AS name,json_extract(${fileJson},'$.mime') AS mime,
      json_extract(${fileJson},'$.uri') AS uri,
      CASE WHEN ${encoded} IS NOT NULL THEN 'inline' ELSE 'media' END AS encoding,
      CASE WHEN ${encoded} IS NOT NULL THEN ${inlineBytes} ${
      blobs ? "ELSE b.bytes" : ""
    } END AS size,
      ${blobs ? "length(b.data)" : "NULL"} AS actualSize ${joins}`).all(input);
    if (facts.length !== refs.length) {
      rejected(
        "Recalled attachment is no longer available",
        "attachment.unreadable",
      );
    }
    let total = 0;
    for (const fact of facts) {
      const size = fact.size;
      if (
        typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
        size > MAX_UPLOAD_BYTES || (total += size) > this.policy.maxbytes
      ) rejected("Recalled attachments exceed the upload byte limit");
      if (
        fact.encoding === "media" &&
        (typeof fact.uri !== "string" ||
          !/^media:[a-f0-9]{64}$/.test(fact.uri) || fact.actualSize !== size)
      ) rejected("Recalled attachment has no stored upload bytes");
    }
    signal?.throwIfAborted();
    const bodies = db.prepare(
      `SELECT m.session_id,m.id,json_extract(${fileJson},'$.name') AS name,json_extract(${fileJson},'$.mime') AS mime,
      json_extract(${fileJson},'$.uri') AS uri,${encoded} AS inline,${
        blobs ? "b.data" : "NULL"
      } AS bytes ${joins}`,
    ).all(input);
    if (bodies.length !== refs.length) {
      rejected("Recalled attachment changed during preparation");
    }
    return bodies.map((body, index) => {
      const fact = facts[index];
      if (
        body.id !== fact.id || body.session_id !== fact.session_id ||
        body.uri !== fact.uri || body.name !== fact.name ||
        body.mime !== fact.mime
      ) rejected("Recalled attachment changed during preparation");
      const data = typeof body.inline === "string"
        ? body.inline
        : body.bytes instanceof Uint8Array
        ? encodeBase64(body.bytes)
        : undefined;
      if (
        data === undefined || data.length % 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || uploadSize(data) !== fact.size
      ) rejected("Invalid recalled attachment bytes");
      return {
        ref: refs[index],
        part: {
          kind: "file",
          source: "upload",
          name: typeof fact.name === "string" && fact.name
            ? fact.name
            : "attachment",
          mime: typeof fact.mime === "string" && fact.mime
            ? fact.mime
            : "application/octet-stream",
          dataBase64: data,
        },
      };
    });
  }
  readers(): HistoryReaderMembers {
    return {
      "history.list": (input, signal) => this.list(signal, input.directory),
      "history.entries": (input, signal) =>
        Promise.resolve(this.entries(input.keys, signal)),
      "history.attachments": (input, signal) =>
        Promise.resolve(this.attachments(input.refs, signal)),
    };
  }
}

/** The adapter fallback reads the same owned SQLite facts as the A10 worker. */
export function localHistory(
  prepare: (signal: AbortSignal) => HistoryInput | undefined,
  policy: Pick<AttachmentPolicy, "maxrefs" | "maxbytes">,
): HistoryReads {
  function open(lifetime: AbortSignal) {
    const native = prepare(lifetime);
    if (!native) throw new Error("The native prompt history is unavailable");
    const { source, signal } = native;
    let identity: string | undefined;
    async function read<T>(select: (db: HistoryDB) => T): Promise<T> {
      return await withNativeTranscriptDb(
        source,
        signal,
        function selectFile(db, path) {
          const current = nativeFileIdentity(path);
          identity ??= current;
          if (identity !== current) {
            throw new Error(
              "Native prompt history source changed",
            );
          }
          const value = select(db);
          if (identity !== nativeFileIdentity(path)) {
            throw new Error(
              "Native prompt history source changed",
            );
          }
          return value;
        },
      );
    }
    function query<T>(select: (reader: HistoryReader) => T): Promise<T> {
      return read((db) => select(new HistoryReader(() => db, policy)));
    }
    return { read, query, signal };
  }
  async function attachments(
    refs: HistoryAttachmentRef[],
    lifetime: AbortSignal,
  ) {
    lifetime.throwIfAborted();
    if (!refs.length) return [];
    const { query, signal } = open(lifetime);
    return await query((reader) => reader.attachments(refs, signal));
  }
  return {
    async entry(id, messageID, lifetime) {
      const { query, signal } = open(lifetime);
      const [entry] = await query((reader) =>
        reader.entries([{ sessionID: id, messageID }], signal)
      );
      return entry;
    },
    async listHistory(lifetime, directory) {
      const { read, signal } = open(lifetime);
      return await HistoryReader.listFrom(
        read,
        function yieldHistory() {
          return new Promise((resolve) => setTimeout(resolve, 0));
        },
        signal,
        directory,
      );
    },
    async attachment(ref, signal) {
      const [item] = await attachments([ref], signal);
      return item.part;
    },
    attachments,
  };
}
