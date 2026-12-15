// SPDX-License-Identifier: LGPL-3.0-only
import type { UsageCallFact, UsageReadResult } from "@otk/contract";
import type { BootstrapDb } from "./db.ts";
import type { Messages } from "./messages.ts";
import type { Directory } from "./directory.ts";
import { assistantSettled } from "./map.ts";
import { reportedNumber, reportedTokens } from "./usage-values.ts";

/** Each native call is projected once. The host owns totals and ordering. */
export async function readUsage(
  db: BootstrapDb,
  messages: Messages,
  directory: Directory,
  id: string,
  turnID: string,
  signal?: AbortSignal,
): Promise<UsageReadResult> {
  const rows = db.usageMessages(id, turnID, signal);
  if (rows) return { calls: [...rows] };
  const calls: UsageCallFact[] = [];
  for await (
    const { info, parts } of messages.scan(
      id,
      await directory.resolve(id),
      signal,
    )
  ) {
    if (
      info.role !== "assistant" || info.summary === true ||
      (info.parentID ?? info.id) !== turnID
    ) continue;
    calls.push({
      id: info.id,
      model: { provider: info.providerID, model: info.modelID! },
      tokens: reportedTokens(info.tokens),
      cost: reportedNumber(info.cost, false) ?? undefined,
      completed: assistantSettled(info),
      time: { start: info.time.created, end: info.time.completed },
      tools: parts.filter((part) => part.type === "tool").map((part) => ({
        id: part.id,
        name: part.tool!,
        ...(part.state?.title == null ? {} : { summary: part.state.title }),
      })),
    });
  }
  return { calls };
}
