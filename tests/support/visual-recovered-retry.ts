// SPDX-License-Identifier: LGPL-3.0-only
import {
  lifecycleRecord,
  mapMessage,
  type NativeMessage,
} from "@otk/harness-opencode-v2-server";
import { VISUAL_TIME } from "./visual-canon-content.ts";

/** A retained V2 transcript: one prompt, two attempts and a successful idle. */
export function recoveredRetryMessages(sessionID: string) {
  const created = VISUAL_TIME - 50_000;
  const model = { providerID: "fixture", id: "studio" };
  const error = {
    type: "provider.transport",
    message: "WebSocket closed with code 1006",
  } as const;
  const retry = { attempt: 2, at: created + 5_000, error };
  const raw: NativeMessage[] = [
    {
      id: "msg_visual_retry_prompt",
      type: "user",
      text: "Transcript for canonical-child",
      time: { created },
    },
    {
      id: "msg_visual_attempt_one",
      type: "assistant",
      agent: "build",
      model,
      content: [{ type: "text", text: "I checked the release checklist." }],
      finish: "error",
      error,
      retry,
      time: { created: created + 1_000, completed: created + 3_000 },
    },
    {
      id: "msg_visual_retry_continuation",
      type: "synthetic",
      text:
        "The previous response was interrupted. Continue from where you left off without repeating completed content.",
      time: { created: retry.at },
    },
    {
      id: "msg_visual_attempt_two",
      type: "assistant",
      agent: "build",
      model,
      content: [{ type: "text", text: "The release checklist is ready." }],
      finish: "stop",
      time: { created: retry.at + 1_000, completed: retry.at + 3_000 },
    },
    {
      id: "msg_visual_retry_idle",
      type: "idle",
      outcome: "succeeded",
      time: { created: retry.at + 3_001 },
    },
    {
      id: "msg_visual_retry_context",
      type: "system",
      text: "Available tool catalog updated.",
      time: { created: retry.at + 3_002 },
    },
  ];
  const scheduled = lifecycleRecord({
    id: "evt_visual_retry",
    type: "session.retry.scheduled",
    created: created + 3_001,
    data: {
      sessionID: "ses_visual_retry",
      assistantMessageID: raw[1].id,
      ...retry,
    },
  }, sessionID);
  const messages = raw.map((row, i) =>
    mapMessage(row, sessionID, {
      order: i < 2 ? i + 1 : i + 2,
      agent: "build",
      model,
      replyTo: raw[0].id,
    })
  );
  messages.splice(2, 0, { ...scheduled, sourceOrder: 3 });
  return messages;
}
