// SPDX-License-Identifier: LGPL-3.0-only
import {
  lifecycleRecord,
  mapMessage,
  type NativeMessage,
  nativeMessageFact,
} from "@otk/harness-opencode-v2-server";
import type { Message, RpcParams, RpcResult } from "@otk/protocol";
import { VISUAL_TIME } from "./visual-canon-content.ts";
import { observedMessageFact } from "./transcript-observation.ts";

export async function seedRecoveredRetry(
  client: {
    rpc(
      method: "projects.visit",
      params: RpcParams<"projects.visit">,
    ): Promise<RpcResult<"projects.visit">>;
  },
  directory: string,
  sessionID: string,
  messages: Message[],
) {
  // Opening a conversation only records a visit for an existing project.
  const project = await client.rpc("projects.visit", {
    directory,
    active: true,
  });
  if (!project) throw new Error("Missing recovered retry project");
  messages.splice(0, messages.length, ...recoveredRetryMessages(sessionID));
}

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
    observedMessageFact(
      sessionID,
      nativeMessageFact(mapMessage(row, sessionID, {
        order: i < 2 ? i + 1 : i + 2,
        agent: "build",
        model,
        replyTo: raw[0].id,
      })),
    )
  );
  messages.splice(
    2,
    0,
    observedMessageFact(
      sessionID,
      nativeMessageFact({ ...scheduled, sourceOrder: 3 }),
    ),
  );
  return messages;
}
