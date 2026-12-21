// SPDX-License-Identifier: LGPL-3.0-only
import {
  mapMessage,
  type NativeMessage,
  nativeMessageFact,
} from "@otk/harness-opencode-v2-server";
import { VISUAL_TIME } from "./visual-canon-content.ts";
import { observedMessageFact } from "./transcript-observation.ts";

/** Two retained turns on either side of a native V2 compaction boundary. */
export function compactedMessages(sessionID: string) {
  const created = VISUAL_TIME - 50_000;
  const agent = "build";
  const model = { providerID: "fixture", id: "studio" };
  const raw: NativeMessage[] = [{
    id: "msg_visual_compaction_first_prompt",
    type: "user",
    text: "Transcript for canonical-child",
    time: { created },
  }, {
    id: "msg_visual_compaction_first_reply",
    type: "assistant",
    agent,
    model,
    content: [{ type: "text", text: "I reviewed the release checklist." }],
    finish: "stop",
    time: { created: created + 1_000, completed: created + 3_000 },
  }, {
    id: "msg_visual_compaction_summary",
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary:
      "**Release context**\n\nThe checklist passed. Keep the rollback notes.",
    tokens: {
      input: 48_000,
      output: 2_400,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    time: { created: created + 5_000 },
  }, {
    id: "msg_visual_compaction_latest_prompt",
    type: "user",
    text: "What should we keep for the handoff?",
    time: { created: created + 7_000 },
  }, {
    id: "msg_visual_compaction_latest_reply",
    type: "assistant",
    agent,
    model,
    content: [{ type: "text", text: "Keep the checklist and rollback notes." }],
    finish: "stop",
    time: { created: created + 8_000, completed: created + 10_000 },
  }];
  return raw.map((row, i) =>
    observedMessageFact(
      sessionID,
      nativeMessageFact(mapMessage(row, sessionID, {
        order: i + 1,
        agent,
        model,
        replyTo: row.type === "assistant" ? raw[i - 1].id : undefined,
      })),
    )
  );
}
