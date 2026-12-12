// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AgentColor,
  compareMessages,
  isRealPrompt,
  type LatestPrompt,
  type Message,
  type MessagePage,
  reduceMessage,
} from "@otk/protocol";
import type { SessionAgentFact } from "@otk/contract";

export function pageAgentColors(
  items: readonly Message[],
  agents: readonly SessionAgentFact[],
): Record<string, AgentColor> {
  const visible = new Set(items.flatMap(function agent(message) {
    return "agent" in message && message.agent ? [message.agent] : [];
  }));
  return Object.fromEntries(agents.flatMap(function color({ id, color }) {
    return visible.has(id) && color &&
        (color === "accent" || color === "secondary" || color.startsWith("#"))
      ? [[id, color as AgentColor]]
      : [];
  }));
}

/** Only the in-stream-owned rows participate in a pull's page baseline. */
export function foldCoveredCatchup(
  items: readonly Message[],
  catchup: MessagePage["catchup"],
): { items: Message[]; prompt?: LatestPrompt } {
  const rows = new Map(items.map(function row(message) {
    return [message.id, message];
  }));
  for (const { event } of catchup) {
    let id: string;
    if (event.op === "message.upsert") id = event.message.id;
    else if (
      event.op === "message.remove" || event.op === "part.upsert" ||
      event.op === "part.remove"
    ) id = event.messageID;
    else continue;
    if (!rows.has(id)) continue;
    const result = reduceMessage(rows.get(id), event);
    if (result) rows.set(id, result);
    else rows.delete(id);
  }
  const final = [...rows.values()];
  const prompt = final.filter(isRealPrompt).reduce<
    Extract<Message, { role: "user" }> | undefined
  >(
    function latest(previous, current) {
      return !previous || compareMessages(previous, current) < 0
        ? current
        : previous;
    },
    undefined,
  );
  return {
    items: final,
    ...(prompt
      ? {
        prompt: {
          id: prompt.id,
          agent: prompt.agent,
          model: prompt.model,
          variant: prompt.variant,
        },
      }
      : {}),
  };
}

export type MessagePageAssembly =
  & Pick<
    MessagePage,
    "session" | "items" | "from" | "clock" | "version" | "catchup"
  >
  & Partial<
    Pick<
      MessagePage,
      "older" | "prompt" | "turns" | "helpers" | "recovering" | "questionTurns"
    >
  >;

/** Assemble a page from normalized bodies and the host's publication cut.
 * Modeled on packages/harness-opencode-v2-server/transcript.ts:2160-2199.
 */
export function buildMessagePage({
  session,
  items,
  from,
  clock,
  version,
  catchup,
  older = null,
  prompt,
  turns = {},
  helpers = {},
  recovering = [],
  questionTurns,
}: MessagePageAssembly): MessagePage {
  return {
    sessionID: session.id,
    session,
    items,
    from,
    clock,
    version,
    catchup,
    older,
    turns,
    helpers,
    recovering,
    ...(prompt === undefined ? {} : { prompt }),
    ...(questionTurns?.length ? { questionTurns } : {}),
  };
}
