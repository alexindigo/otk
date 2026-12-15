// SPDX-License-Identifier: LGPL-3.0-only
import { uploadSize } from "./native-upload.ts";
import {
  fileImagePartID,
  type ImageAttachmentInput,
  imageAttachmentKey,
  imageEncodedLimit,
  imageMime as mimeImage,
  imageTooLarge,
  inlineImageAttachment,
  toolImagePartID,
} from "./image-reads.ts";
import type { HistoryAttachment } from "./history.ts";
import { type DigestImageFact, imageName, imagePath } from "./digest-images.ts";
import type { DatabaseSync } from "node:sqlite";
import { encodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { record, text } from "./map.ts";
import type { Messages, NativeMessage } from "./messages.ts";

const items = (items: unknown): unknown[] => Array.isArray(items) ? items : [];
const json = (column: string) =>
  `CASE WHEN json_valid(${column}) THEN ${column} END`;
const mediaHash = (uri: unknown) =>
  typeof uri === "string" ? /^media:([a-f0-9]{64})$/.exec(uri)?.[1] : undefined;

function toolFact(
  part: unknown,
  item: unknown,
  ordinal: number,
  agent?: string,
): DigestImageFact[] {
  const { id, name } = record(part);
  const { uri, mime, type, name: filename } = record(item);
  if (
    typeof id !== "string" || type !== "file" || !mimeImage(mime) ||
    typeof uri !== "string"
  ) return [];
  const path = imagePath(uri);
  return [{
    partID: toolImagePartID(id, ordinal),
    source: "tool",
    name: imageName(filename ?? path, "Image"),
    mime,
    ...(path ? { path } : {}),
    tool: text(name),
    agent,
  }];
}

export function nativeImageFacts(message: NativeMessage): DigestImageFact[] {
  if (message.type === "user") {
    return items(message.files).flatMap((file, ordinal) => {
      const { name, mime, data } = record(file);
      return mimeImage(mime)
        ? [{
          partID: fileImagePartID(ordinal),
          source: "attached",
          name: imageName(name, "attachment"),
          mime,
          ...(typeof data === "string" ? { size: uploadSize(data) } : {}),
          text: text(message.text)?.slice(0, 200),
        }]
        : [];
    });
  }
  return message.type === "assistant"
    ? message.content.flatMap((part) =>
      part.type === "tool"
        ? items(record(part.state).content).flatMap((item, ordinal) =>
          toolFact(part, item, ordinal, message.agent)
        )
        : []
    )
    : [];
}

const nativeTools =
  `SELECT m.id AS message_id,p.data AS part,json_extract(m.data,'$.agent') AS agent
  FROM selected m JOIN session_part p ON p.session_id=m.session_id AND p.message_id=m.id
  WHERE p.type='tool' AND json_valid(p.data)
  UNION ALL SELECT m.id, p.value,json_extract(m.data,'$.agent') FROM selected m,
    json_each(${
    json("m.data")
  },'$.content') p WHERE p.type='object' AND json_extract(p.value,'$.type')='tool'`;
const toolFiles =
  `SELECT message_id,json_extract(part,'$.id') AS part_id,json_extract(part,'$.name') AS tool,agent,
  f.key AS ordinal,json_extract(f.value,'$.name') AS name,json_extract(f.value,'$.mime') AS mime,
  json_extract(f.value,'$.uri') AS uri FROM tools,json_each(part,'$.state.content') f
  WHERE f.type='object' AND json_extract(f.value,'$.type')='file' AND json_extract(f.value,'$.mime') LIKE 'image/%'`;
const blobTables = (db: Pick<DatabaseSync, "prepare">) =>
  db.prepare(
    "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('blob','blob_ref')",
  ).get()?.n === 2;

export function sqlImageFacts(
  db: Pick<DatabaseSync, "prepare">,
  session: string,
  keys: readonly string[],
): Map<string, DigestImageFact[]> {
  const out = new Map<string, DigestImageFact[]>();
  if (!keys.length) return out;
  const append = (message: unknown, fact: DigestImageFact) => {
    const id = String(message), rows = out.get(id) ?? [];
    if (!rows.some((row) => row.partID === fact.partID)) rows.push(fact);
    out.set(id, rows);
  };
  const args = [ids.decode(session), JSON.stringify(keys)],
    blobs = blobTables(db);
  const selected =
    "SELECT m.* FROM json_each(?) wanted JOIN session_message m ON m.id=wanted.value WHERE m.session_id=?";
  const data = "json_extract(f.value,'$.data')";
  for (
    const row of db.prepare(`WITH selected AS (${selected})
    SELECT m.id,f.key AS ordinal,json_extract(f.value,'$.name') AS name,json_extract(f.value,'$.mime') AS mime,
    substr(json_extract(m.data,'$.text'),1,200) AS text,
    CASE WHEN ${data} IS NOT NULL THEN length(${data})/4*3-CASE WHEN substr(${data},-2)='==' THEN 2 WHEN substr(${data},-1)='=' THEN 1 ELSE 0 END ${
      blobs ? "ELSE b.bytes" : ""
    } END AS size
    FROM selected m JOIN json_each(${json("m.data")},'$.files') f
    ${
      blobs
        ? "LEFT JOIN blob_ref r ON r.session_id=m.session_id AND r.message_id=m.id AND r.hash=substr(json_extract(CASE WHEN f.type='object' THEN f.value END,'$.uri'),7) LEFT JOIN blob b ON b.hash=r.hash"
        : ""
    }
    WHERE m.type='user' AND f.type='object' AND json_extract(f.value,'$.mime') LIKE 'image/%'`)
      .all(args[1], args[0])
  ) {
    append(row.id, {
      partID: fileImagePartID(Number(row.ordinal)),
      source: "attached",
      name: imageName(row.name, "attachment"),
      mime: String(row.mime),
      text: text(row.text),
      ...(typeof row.size === "number" ? { size: row.size } : {}),
    });
  }
  // CASE ensures even a multi-megabyte inline URI never leaves SQLite in a header scan.
  for (
    const row of db.prepare(
      `WITH selected AS (${selected}),tools AS (${nativeTools}),files AS (${toolFiles})
    SELECT message_id,part_id,ordinal,tool,agent,name,mime,
      CASE WHEN substr(lower(uri),1,5)<>'data:' AND substr(lower(uri),1,6)<>'media:' AND length(uri)<=4096 THEN uri ELSE '' END AS uri
      FROM files WHERE uri IS NOT NULL`,
    ).all(args[1], args[0])
  ) {
    for (
      const fact of toolFact(
        { id: row.part_id, name: row.tool },
        { type: "file", ...row },
        Number(row.ordinal),
        text(row.agent),
      )
    ) {
      if (fact.path === "") delete fact.path;
      append(row.message_id, fact);
    }
  }
  return out;
}

export async function apiImageAttachment(
  messages: Pick<Messages, "imageMessage" | "imageMedia" | "inbox">,
  nativeVersion: string,
  input: ImageAttachmentInput,
  budget: number,
  signal: AbortSignal,
): Promise<HistoryAttachment[]> {
  const key = imageAttachmentKey(input.partID);
  if (!key) return [];
  const readMessage = () =>
    messages.imageMessage(
      input.sessionID,
      input.messageID,
      budget,
      signal,
    );
  let message = await readMessage();
  signal.throwIfAborted();
  let queued: Record<string, unknown> | undefined;
  if (!message && key.tool === undefined) {
    const inbox = await messages.inbox(input.sessionID, signal, budget);
    if (inbox.state === "available") {
      const row = inbox.items.find((row) =>
        row.id === input.messageID && row.type === "user" &&
        row.sessionID === ids.decode(input.sessionID)
      );
      if (row) queued = record(row.payload);
      // Promotion can atomically remove the inbox row after our first GET.
      else message = await readMessage();
    }
  }
  signal.throwIfAborted();
  if (message && !ownsImageMessage(message, nativeVersion, input)) return [];
  let item: Record<string, unknown>;
  if (key.tool === undefined && (queued || message?.type === "user")) {
    item = record(
      items(queued ? queued.files : record(message).files)[key.ordinal],
    );
  } else if (key.tool !== undefined && message?.type === "assistant") {
    const matches = items(message.content).map(record).filter((part) =>
      part.type === "tool" && part.id === key.tool
    );
    if (matches.length !== 1) return [];
    item = record(items(record(matches[0].state).content)[key.ordinal]);
    if (item.type !== "file") return [];
  } else return [];
  if (!mimeImage(item.mime)) return [];
  const hash = mediaHash(item.uri);
  if (!hash) return inlineImageAttachment(input, item);
  const bytes = await messages.imageMedia(hash, input.maxBytes, signal);
  signal.throwIfAborted();
  if (bytes.byteLength > input.maxBytes) imageTooLarge();
  if (
    createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !== hash
  ) return [];
  return inlineImageAttachment(input, { ...item, data: encodeBase64(bytes) });
}

function ownsImageMessage(
  message: NativeMessage,
  version: string,
  input: ImageAttachmentInput,
): boolean {
  if (message.id !== input.messageID) return false;
  // Only the pinned stock GET proves ownership without returning sessionID.
  return "sessionID" in message
    ? message.sessionID === ids.decode(input.sessionID)
    : version === "2.2.6";
}

function attachmentUserSelection(db: Pick<DatabaseSync, "prepare">): string {
  const scope =
    "session_id=(SELECT sid FROM owner) AND id=(SELECT mid FROM owner) AND type='user'";
  const history = `WITH owner(sid,mid) AS (VALUES(?,?))
    SELECT data FROM session_message WHERE ${scope}`;
  const inbox = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_inbox'",
  ).get();
  // Select both native states in one snapshot of the promotion transaction.
  return inbox
    ? `${history} UNION ALL
    SELECT payload AS data FROM session_inbox WHERE ${scope}`
    : history;
}

export function sqlImageAttachment(
  db: Pick<DatabaseSync, "prepare">,
  input: ImageAttachmentInput,
): HistoryAttachment[] {
  const session = ids.decode(input.sessionID),
    { messageID, partID, maxBytes } = input;
  const key = imageAttachmentKey(partID);
  if (!key) return [];
  const maxChars = imageEncodedLimit(maxBytes);
  const bounded = (sql: string) =>
    `SELECT name,mime,length(uri) AS uri_chars,length(data) AS data_chars,
    CASE WHEN length(uri)<=${maxChars} THEN uri END AS uri,
    CASE WHEN length(data)<=${maxChars} THEN data END AS data FROM (${sql})`;
  const selection = "SELECT * FROM session_message WHERE session_id=? AND id=?";
  const attached = key.tool === undefined;
  const item = attached
    ? db.prepare(
      bounded(
        `SELECT json_extract(f.value,'$.name') AS name,json_extract(f.value,'$.mime') AS mime,
    json_extract(f.value,'$.uri') AS uri,json_extract(f.value,'$.data') AS data FROM (${
          attachmentUserSelection(db)
        }) m,
    json_each(${
          json("m.data")
        },'$.files') f WHERE f.key=? AND f.type='object' LIMIT 1`,
      ),
    )
      .get(session, messageID, key.ordinal)
    : db.prepare(
      bounded(
        `WITH selected AS (${selection}),tools AS (${nativeTools}),files AS (${toolFiles})
         SELECT name,mime,uri,NULL AS data FROM files WHERE part_id=? AND ordinal=? LIMIT 1`,
      ),
    ).get(session, messageID, key.tool!, key.ordinal);
  if (!item || !mimeImage(item.mime)) return [];
  if (Number(item.uri_chars) > maxChars || Number(item.data_chars) > maxChars) {
    imageTooLarge();
  }
  const hash = mediaHash(item.uri);
  if (hash && blobTables(db)) {
    const b = db.prepare(
      `SELECT b.bytes,length(b.data) AS actual,CASE WHEN length(b.data)<=? THEN b.data END AS data
      FROM blob_ref r JOIN blob b ON b.hash=r.hash WHERE r.session_id=? AND r.message_id=? AND r.hash=?`,
    )
      .get(maxBytes, session, messageID, hash);
    if (!b || b.bytes !== b.actual) return [];
    if (Number(b.actual) > maxBytes) {
      imageTooLarge();
    }
    if (b.data instanceof Uint8Array) {
      if (createHash("sha256").update(b.data).digest("hex") !== hash) return [];
      return inlineImageAttachment(input, {
        ...item,
        data: encodeBase64(b.data),
      });
    }
    return [];
  }
  return inlineImageAttachment(input, item);
}
