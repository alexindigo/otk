// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "./transcript-publication.ts";
import { hostedFixture, hostedRegistration } from "./hosted-registration.ts";
import type { MessagePage, ModelRef, QuestionRequest } from "@otk/protocol";
import {
  type Info,
  opencodeV1SessionID,
  type RawPart,
  registration as v1Registration,
} from "@otk/harness-opencode-v1";
import {
  type NativeMessage as V2Message,
  type OpenCodeClient,
  opencodeV2SessionID,
  registration,
  type V2Client,
} from "@otk/harness-opencode-v2-server";
import { cfg } from "./config.ts";

export type AnsweredInput = {
  version: string;
  directory: string;
  question: QuestionRequest;
  answers: string[][];
  model: ModelRef;
  promptAt: number;
  askAt: number;
};
type ParallelQuestion = Pick<AnsweredInput, "question" | "answers"> & {
  started: number;
  answered: number;
};
const sessionID = "ses_visual_question";
const promptID = "visual-child-message";
const askID = "visual-question-reply";
const resumeID = "visual-question-resume";
const promptText = "Transcript for canonical-child";
const replyText = "I will retain the full record.";

function nativeQuestions(question: QuestionRequest) {
  return question.questions.map(({ text, ...item }) => ({
    ...item,
    question: text,
  }));
}

async function readV1(input: AnsweredInput): Promise<MessagePage> {
  const id = opencodeV1SessionID.encode(sessionID);
  const model = {
    providerID: input.model.provider,
    modelID: input.model.model,
  };
  const { question, answers, promptAt, askAt, directory } = input;
  const started = askAt + 1_000, answered = askAt + 9_000;
  const rows: { info: Info; parts: RawPart[] }[] = [{
    info: {
      id: promptID,
      sessionID,
      role: "user",
      time: { created: promptAt },
      agent: "build",
      model: { ...model, variant: "high" },
    },
    parts: [{
      id: "visual-child-text",
      messageID: promptID,
      sessionID,
      type: "text",
      text: promptText,
    }],
  }, {
    info: {
      id: askID,
      sessionID,
      role: "assistant",
      parentID: promptID,
      agent: "build",
      ...model,
      finish: "tool-calls",
      time: { created: askAt, completed: answered },
    },
    parts: [{
      id: "visual-question-part",
      messageID: askID,
      sessionID,
      type: "tool",
      tool: "question",
      callID: question.id,
      state: {
        status: "completed",
        input: { questions: nativeQuestions(question) },
        metadata: { answers },
        time: { start: started, end: answered },
      },
    }],
  }, {
    info: {
      id: resumeID,
      sessionID,
      role: "assistant",
      parentID: promptID,
      agent: "build",
      ...model,
      finish: "stop",
      time: { created: answered, completed: askAt + 10_000 },
    },
    parts: [{
      id: "visual-question-continuation",
      messageID: resumeID,
      sessionID,
      type: "text",
      text: replyText,
      time: { start: answered, end: askAt + 10_000 },
    }],
  }];
  function fetchNative(url: RequestInfo | URL) {
    const path = new URL(String(url)).pathname;
    if (path === `/session/${sessionID}/message`) {
      return Promise.resolve(Response.json(rows));
    }
    if (path === `/session/${sessionID}`) {
      return Promise.resolve(Response.json({
        id: sessionID,
        directory,
        title: "Confirm the composer layout",
        projectID: "otk",
        time: { created: promptAt, updated: askAt + 10_000 },
      }));
    }
    throw new Error(`Unexpected visual V1 native read: ${path}`);
  }
  const settings = cfg();
  const adapter = hostedRegistration(
    v1Registration(settings, fetchNative),
    settings.messages,
  );
  try {
    return await adapter.core.snapshotMessages!(id, {});
  } finally {
    await adapter.core.stop();
  }
}

function nativeV2QuestionTool(
  { question, answers, started, answered }: ParallelQuestion,
): Extract<NativeV2Content, { type: "tool" }> {
  return {
    type: "tool",
    id: question.id,
    name: "question",
    time: { created: started, ran: started, completed: answered },
    state: {
      status: "completed",
      input: { questions: nativeQuestions(question) },
      metadata: { answers },
      content: [{ type: "text", text: "The user answered the question." }],
    },
  };
}

type NativeV2Content = Extract<
  V2Message,
  { type: "assistant" }
>["content"][number];

export async function readV2AnsweredQuestions(
  input: AnsweredInput,
  parallel?: ParallelQuestion,
  continued = true,
  continuationSteps = 1,
): Promise<MessagePage> {
  const id = opencodeV2SessionID.encode(sessionID);
  const model = { providerID: input.model.provider, id: input.model.model };
  const { question, answers, promptAt, askAt, directory } = input;
  const started = askAt + 1_000,
    answered = askAt + 9_000,
    resumed = Math.max(answered, parallel?.answered ?? answered),
    completed = resumed + 1_000;
  function continuation(at: number): V2Message {
    const elapsed = at * 1_000;
    return {
      id: at ? `${resumeID}-${at}` : resumeID,
      type: "assistant",
      agent: "build",
      model,
      time: {
        created: resumed + elapsed,
        streamed: completed + elapsed,
        completed: completed + elapsed,
      },
      content: [{ type: "text", text: replyText }],
    };
  }
  const rows: V2Message[] = [
    ...(continued
      ? Array.from({ length: continuationSteps }, (_, at) => continuation(at))
        .reverse()
      : []),
    {
      id: askID,
      type: "assistant",
      agent: "build",
      model,
      time: { created: askAt, streamed: started, completed: resumed },
      content: [
        nativeV2QuestionTool({ question, answers, started, answered }),
        ...(parallel ? [nativeV2QuestionTool(parallel)] : []),
      ],
    },
    {
      id: promptID,
      type: "user",
      text: promptText,
      time: { created: promptAt },
    },
  ];
  // Stub only the native SDK responses. The production reader establishes
  // chronology and classifies the records before the scene sees any message.
  const api = {
    message: {
      list: function listNativeMessages(
        { limit, cursor }: { limit: number; cursor?: string },
      ) {
        const at = cursor === undefined ? 0 : Number(cursor);
        const next = at + limit;
        return Promise.resolve({
          data: rows.slice(at, next),
          cursor: next < rows.length ? { next: String(next) } : {},
        });
      },
    },
    session: {
      get: () =>
        Promise.resolve({
          id: sessionID,
          projectID: "otk",
          location: { directory },
          title: "Confirm the composer layout",
          time: { created: promptAt, updated: completed },
        }),
    },
  };
  const client = {
    service: { version: input.version },
    read: <T>(
      run: (api: OpenCodeClient) => Promise<T>,
      _signal: Parameters<V2Client["read"]>[1],
      _lane: Parameters<V2Client["read"]>[2],
    ) => run(api as unknown as OpenCodeClient),
  } as V2Client;
  const { harness, messages } = cfg();
  const { core, native } = hostedFixture(
    registration,
    { serviceFile: "", harness, messages },
    {},
    testPublication(messages),
  );
  Object.defineProperty(native.stream, "client", { value: client });
  try {
    return await core.snapshotMessages!(id, {});
  } finally {
    native.transcript.release();
  }
}

export function readAnsweredQuestion(
  input: AnsweredInput,
): Promise<MessagePage> {
  return input.version.startsWith("1.")
    ? readV1(input)
    : readV2AnsweredQuestions(input);
}
