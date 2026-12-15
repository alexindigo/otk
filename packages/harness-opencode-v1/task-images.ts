// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import {
  fileImagePartID,
  type ImageAttachmentInput,
  imageAttachmentKey,
  imageEncodedLimit,
  imageMime,
  inlineImageAttachment,
  toolImagePartID,
} from "./image-reads.ts";
import type { HistoryAttachment } from "./history.ts";
import { type DigestImageFact, imageName, imagePath } from "./digest-images.ts";
import type { Info, RawPart } from "./types.ts";
import type { Messages, NativeMessage } from "./messages.ts";
import { imageTooLarge, NativeRequestFailure } from "./client.ts";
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
    partID: tool ? toolImagePartID(id, ordinal) : fileImagePartID(ordinal),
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

export function v1ApiImageAttachment(
  message: NativeMessage,
  input: ImageAttachmentInput,
): HistoryAttachment[] {
  const key = imageAttachmentKey(input.partID);
  const session = ids.decode(input.sessionID);
  if (
    !key || message?.info?.id !== input.messageID ||
    message.info.sessionID !== session || !Array.isArray(message.parts)
  ) return [];
  const parts = message.parts.filter((part) =>
    part?.sessionID === session && part.messageID === input.messageID
  );
  if (key.tool === undefined && message.info.role === "user") {
    const file = parts.filter((p) => p.type === "file")[key.ordinal];
    return file
      ? inlineImageAttachment(input, {
        name: file.filename,
        mime: file.mime,
        uri: file.url,
      })
      : [];
  }
  if (key.tool === undefined || message.info.role !== "assistant") return [];
  const tools = parts.filter((p) => p.type === "tool" && p.id === key.tool);
  if (tools.length !== 1 || !tools[0].tool) return [];
  const state = tools[0].state;
  const file = Array.isArray(state?.attachments)
    ? state.attachments[key.ordinal]
    : undefined;
  return file
    ? inlineImageAttachment(input, {
      name: file.filename ?? (tools[0].tool === "read"
        ? state?.input?.filePath ?? state?.input?.path
        : undefined),
      mime: file.mime,
      uri: file.url,
    })
    : [];
}

export async function readV1ImageAttachment(
  messages: Messages,
  input: ImageAttachmentInput,
  attachmentBudget: number,
  signal: AbortSignal,
): Promise<HistoryAttachment[]> {
  signal.throwIfAborted();
  try {
    const message = await messages.get(
      input.sessionID,
      input.messageID,
      signal,
      undefined,
      attachmentBudget,
    );
    signal.throwIfAborted();
    return v1ApiImageAttachment(message, input);
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof NativeRequestFailure &&
      error.code === "resource.missing"
    ) return [];
    throw error;
  }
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
  const key = imageAttachmentKey(partID);
  if (!key) return [];
  const attached = key.tool === undefined;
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
      imageEncodedLimit(maxBytes),
      key.ordinal,
      ...(attached ? [] : [key.tool!]),
    );
  if (!row || !imageMime(row.mime)) {
    return [];
  }
  if (row.chars && !row.url) imageTooLarge();
  return inlineImageAttachment(input, { ...row, uri: row.url });
}
