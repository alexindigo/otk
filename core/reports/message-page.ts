// SPDX-License-Identifier: LGPL-3.0-only
import type { MessagePage } from "@otk/protocol";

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
