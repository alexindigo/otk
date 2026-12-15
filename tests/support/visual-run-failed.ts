// SPDX-License-Identifier: LGPL-3.0-only
import {
  factsFrom,
  mapMessage,
  type NativeMessage,
  nativeMessageFact,
  opencodeV2SessionID,
  scalarMessage,
} from "@otk/harness-opencode-v2-server";
import type { Message } from "@otk/protocol";
import { scriptedTranscript } from "./native-testing.ts";
import { VISUAL_TIME } from "./visual-canon-content.ts";
import { observedMessageFact } from "./transcript-observation.ts";

/** Native terminal error, anchored to the same prompt as the partial reply. */
export async function failedRunMessages(presentationSessionID: string) {
  const nativeID = "ses_visual_run_failed";
  const sessionID = opencodeV2SessionID.encode(nativeID);
  const created = VISUAL_TIME - 50_000;
  const finished = created + 4_000;
  const model = { providerID: "fixture", id: "studio" };
  const error = {
    type: "provider.auth",
    message: "The provider refused the release check.",
    status: 401,
  } as const;
  const raw: NativeMessage[] = [{
    id: "msg_visual_failed_prompt",
    type: "user",
    text: "Transcript for canonical-child",
    time: { created },
  }, {
    id: "msg_visual_failed_reply",
    type: "assistant",
    agent: "build",
    model,
    content: [{
      type: "text",
      text: "I started checking the release bundle.",
    }],
    finish: "error",
    error,
    time: { created: created + 1_000, completed: finished - 1 },
  }, {
    id: "msg_visual_failed_idle",
    type: "idle",
    outcome: "failed",
    error,
    time: { created: finished },
  }];
  const scalars = raw.map((row, i) => scalarMessage(row, i + 1, raw[0].id));
  const facts = factsFrom(scalars, raw.map((row) => row.id));
  const messages: Message[] = raw.slice(0, 2).map((row) =>
    observedMessageFact(
      sessionID,
      nativeMessageFact(
        mapMessage(row, sessionID, facts.contexts[row.id]),
      ),
    )
  );
  const diagnostic = "request:failure:execution:evt_visual_failed_idle";
  const observations = await scriptedTranscript(
    sessionID,
    [{
      // A durable control observation establishes the position without adding
      // another visible message to the canonical scene.
      id: "evt_visual_failed_viewed",
      type: "session.viewed",
      created: finished - 1,
      durable: { aggregateID: nativeID, seq: raw.length },
      data: { sessionID: nativeID, idle: created - 1 },
    }, {
      id: "evt_visual_failed_idle",
      type: "session.execution.failed",
      created: finished,
      durable: { aggregateID: nativeID, seq: raw.length + 1 },
      data: { sessionID: nativeID, error },
    }],
    [diagnostic],
    { sessionID: nativeID, rows: raw },
  );
  // The canonical scene displays the retained diagnostic, not its underlying
  // native idle row. Rebase only the external presentation identity as before.
  messages.push(...observations.filter((message) => message.id === diagnostic));
  return messages.map((message) => ({
    ...message,
    sessionID: presentationSessionID,
    parts: message.parts.map((part) => {
      if (part.kind !== "external" || !part.failure?.facts?.target) return part;
      return {
        ...part,
        failure: {
          ...part.failure,
          facts: {
            ...part.failure.facts,
            target: {
              ...part.failure.facts.target,
              sessionID: presentationSessionID,
            },
          },
        },
      };
    }),
  }));
}
