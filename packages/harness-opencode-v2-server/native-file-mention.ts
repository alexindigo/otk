// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptPartFact } from "@otk/contract";

/** Read native metadata without inventing tags for older file attachments. */
export function readNativeFileMention(
  file: { mention?: unknown },
): PromptPartFact["mention"] {
  const mention = file.mention;
  if (!mention || typeof mention !== "object") return;
  if (!("start" in mention && "end" in mention && "text" in mention)) return;
  const { start, end, text } = mention;
  if (
    typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
    typeof end !== "number" || !Number.isSafeInteger(end) || end <= start ||
    typeof text !== "string" || text.length !== end - start
  ) return;
  return { start, end, text };
}
