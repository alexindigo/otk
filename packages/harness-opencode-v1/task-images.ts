// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import {
  type DigestImageFact,
  type HistoryAttachment,
  type ImageAttachmentInput,
  imageName,
  imagePath,
} from "@otk/harness";
import { OperationFailure, uploadSize } from "@otk/protocol";
import type { Info, RawPart } from "./types.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";

function fact(
  id: string,
  ordinal: number,
  item: { filename?: unknown; mime?: unknown; url?: unknown },
  tool?: string,
  agent?: string,
  text?: string,
): DigestImageFact[] {
  if (
    typeof item.mime !== "string" || !item.mime.startsWith("image/") ||
    typeof item.url !== "string"
  ) return [];
  const path = tool ? imagePath(item.url) : undefined;
  return [{
    partID: tool ? `tool:${id}:${ordinal}` : `file:${ordinal}`,
    source: tool ? "tool" : "attached",
    name: imageName(item.filename ?? path, tool ? "Image" : "attachment"),
    mime: item.mime,
    ...(path ? { path } : {}),
    tool,
    agent,
    text,
  }];
}

export function v1ImageFacts(
  info: Info,
  parts: readonly RawPart[],
): DigestImageFact[] {
  const firstText = parts.find((p) => p.type === "text" && !p.synthetic)?.text
    ?.slice(0, 200);
  if (info.role === "user") {
    return parts.filter((p) => p.type === "file").flatMap((p, n) =>
      fact(p.id, n, p, undefined, undefined, firstText)
    );
  }
  return parts.flatMap((p) => {
    if (p.type !== "tool" || !p.tool) return [];
    const state = p.state;
    return state?.attachments?.flatMap((item, n) =>
      fact(
        p.id,
        n,
        {
          ...item,
          filename: item.filename ?? (p.tool === "read"
            ? state.input?.filePath ?? state.input?.path
            : undefined),
        },
        p.tool,
        info.agent ?? undefined,
      )
    ) ?? [];
  });
}

const data = "CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END";
const files = `WITH parts AS (
  SELECT p.id,p.message_id,${data} AS data,json_extract(m.data,'$.agent') AS agent,
    json_extract(m.data,'$.role') AS role
  FROM json_each(?) wanted JOIN message m ON m.id=wanted.value
  JOIN part p ON p.session_id=m.session_id AND p.message_id=m.id WHERE m.session_id=?
), files AS (
  SELECT id,message_id,NULL AS tool,NULL AS agent,row_number() OVER (PARTITION BY message_id ORDER BY id)-1 AS ordinal,data AS item,
    NULL AS fallback_name,(SELECT substr(json_extract(${data},'$.text'),1,200) FROM part p WHERE p.message_id=parts.message_id
      AND json_extract(${data},'$.type')='text' AND coalesce(json_extract(${data},'$.synthetic'),0)=0 ORDER BY p.id LIMIT 1) AS text
  FROM parts WHERE role='user' AND json_extract(data,'$.type')='file'
  UNION ALL
  SELECT parts.id,parts.message_id,json_extract(parts.data,'$.tool'),parts.agent,attached.key,attached.value,
    CASE WHEN json_extract(parts.data,'$.tool')='read' THEN coalesce(json_extract(parts.data,'$.state.input.filePath'),json_extract(parts.data,'$.state.input.path')) END,NULL
  FROM parts,json_each(parts.data,'$.state.attachments') attached
  WHERE role='assistant' AND json_extract(parts.data,'$.type')='tool' AND attached.type='object'
)`;

export function v1SqlImageFacts(
  db: Pick<DatabaseSync, "prepare">,
  session: string,
  keys: string[],
) {
  const out = new Map<string, DigestImageFact[]>();
  if (!keys.length) return out;
  for (
    const row of db.prepare(
      `${files} SELECT id,message_id,tool,agent,ordinal,text,
     coalesce(json_extract(item,'$.filename'),fallback_name) AS filename,json_extract(item,'$.mime') AS mime,
    CASE WHEN substr(lower(json_extract(item,'$.url')),1,5)<>'data:' AND length(json_extract(item,'$.url'))<=4096
    THEN json_extract(item,'$.url') ELSE '' END AS url
    FROM files WHERE json_extract(item,'$.mime') LIKE 'image/%' AND json_extract(item,'$.url') IS NOT NULL`,
    )
      .all(JSON.stringify(keys), ids.decode(session))
  ) {
    const id = String(row.message_id);
    out.set(id, [
      ...out.get(id) ?? [],
      ...fact(
        String(row.id),
        Number(row.ordinal),
        row,
        typeof row.tool === "string" ? row.tool : undefined,
        typeof row.agent === "string" ? row.agent : undefined,
        typeof row.text === "string" ? row.text : undefined,
      ),
    ]);
  }
  return out;
}

export function v1SqlImageAttachment(
  db: Pick<DatabaseSync, "prepare">,
  input: ImageAttachmentInput,
): HistoryAttachment[] {
  const { sessionID, messageID, partID, maxBytes } = input;
  const attached = partID.startsWith("file:"), split = partID.lastIndexOf(":");
  const row = db.prepare(
    `${files} SELECT coalesce(json_extract(item,'$.filename'),fallback_name) AS name,json_extract(item,'$.mime') AS mime,
    length(json_extract(item,'$.url')) AS chars,
    CASE WHEN length(json_extract(item,'$.url'))<=? THEN json_extract(item,'$.url') END AS url
    FROM files WHERE ordinal=? AND ${
      attached ? "tool IS NULL" : "tool IS NOT NULL AND id=?"
    }`,
  )
    .get(
      JSON.stringify([messageID]),
      ids.decode(sessionID),
      Math.ceil(maxBytes / 3) * 4 + 256,
      Number(partID.slice(split + 1)),
      ...(attached ? [] : [partID.slice(5, split)]),
    );
  if (!row || typeof row.mime !== "string" || !row.mime.startsWith("image/")) {
    return [];
  }
  const large = () => {
    throw new OperationFailure(
      "rejected",
      "image-too-large",
      new Error("Image exceeds the byte limit"),
    );
  };
  if (row.chars && !row.url) large();
  const dataBase64 = typeof row.url === "string"
    ? /^data:image\/[^;,]+;base64,([A-Za-z0-9+/]*={0,2})$/is.exec(row.url)?.[1]
    : undefined;
  if (!dataBase64 || dataBase64.length % 4) return [];
  if (uploadSize(dataBase64) > maxBytes) large();
  return [{
    ref: { messageID, partID },
    part: {
      kind: "file",
      source: "upload",
      name: imageName(row.name, "Image"),
      mime: row.mime,
      dataBase64,
    },
  }];
}
