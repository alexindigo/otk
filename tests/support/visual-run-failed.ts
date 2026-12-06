// SPDX-License-Identifier: LGPL-3.0-only
import {
  factsFrom,
  mapMessage,
  type NativeMessage,
  opencodeV2SessionID,
  scalarMessage,
  Transcript,
  V2Client,
} from "@otk/harness-opencode-v2-server";
import type { Message } from "@otk/protocol";
import { cfg } from "./config.ts";
import { testPublication } from "./transcript-publication.ts";
import { VISUAL_TIME } from "./visual-canon-content.ts";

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
    mapMessage(row, sessionID, facts.contexts[row.id])
  );
  const connection = new AbortController();
  const config = cfg();
  const client = new V2Client(
    {
      endpoint: { url: "http://127.0.0.1:1" },
      version: "2.2.6",
      pid: Deno.pid,
    },
    config.harness.requestms,
    connection.signal,
    () => {
      throw new Error("Unexpected native I/O in terminal failure replay");
    },
  );
  const transcript = new Transcript({
    publication: testPublication(config.messages),
    client: () => client,
    policy: config.messages,
    facts: ({ messages }) => Promise.resolve(factsFrom(scalars, messages)),
    sequence: () => Promise.resolve(scalars.length),
    content(_id, event) {
      if (event.op === "message.upsert") messages.push(event.message);
    },
    invalidated() {},
    diagnostic(error) {
      throw error;
    },
  });
  try {
    transcript.subscriptions(sessionID, 1);
    await transcript.executionFailure({
      id: "evt_visual_failed_idle",
      type: "session.execution.failed",
      created: finished,
      data: { sessionID: nativeID, error },
    });
    // The external visual harness supplies this session ID; the native event
    // was still routed on its real plugin-qualified identity above.
    return messages.map((message) => ({
      ...message,
      sessionID: presentationSessionID,
      parts: message.parts.map((part) => {
        if (part.kind !== "external" || !part.failure?.facts?.target) {
          return part;
        }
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
  } finally {
    connection.abort();
    await transcript.stop();
  }
}
