// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { QuestionTranscriptTurn } from "@otk/client";
import Message from "./Message.tsx";
import { QuestionCallRecord } from "./QuestionAnswers.tsx";
import "./QuestionTurnMessages.css" with { type: "text" };

export default function QuestionTurnMessages(props: {
  turns: readonly QuestionTranscriptTurn[];
  messageProps: Pick<
    ComponentProps<typeof Message>,
    | "sidecarId"
    | "sessionTitle"
    | "prefs"
    | "directory"
    | "onOpenChild"
    | "permissions"
  >;
  replyFooter: Pick<
    ComponentProps<typeof Message>,
    | "work"
    | "runStatus"
    | "openRunWork"
    | "usage"
    | "summary"
    | "openUsage"
    | "usageError"
  >;
  bindControl?(
    messageIDs: readonly string[],
    control: import("./Message.tsx").MessageControl,
  ): (() => void) | void;
}) {
  return (
    <For each={props.turns} keyed={(turn) => turn.boundary.firstID}>
      {(turn, index) => {
        const settledCalls = () =>
          turn().questions.filter((call) =>
            call.status !== "running" && call.status !== "pending"
          );
        return (
          <Message
            {...props.messageProps}
            {...(index() === props.turns.length - 1 ? props.replyFooter : {})}
            ownerID={`question-turn:${turn().boundary.firstID}`}
            message={turn().message}
            segments={turn().segments}
            lastID={turn().boundary.lastID}
            turnTiming={turn().boundary.timing}
            articleLabel={turn().questions.length ? "Question" : "Continuation"}
            queued={false}
            control={(control) =>
              props.bindControl?.(
                turn().segments.map(({ messageID }) => messageID),
                control,
              )}
            endContent={settledCalls().length
              ? (
                <For
                  each={settledCalls()}
                  keyed={(call) => call.callID}
                >
                  {(call) => (
                    <div class="otk-question-record">
                      <QuestionCallRecord call={call()} />
                    </div>
                  )}
                </For>
              )
              : undefined}
          />
        );
      }}
    </For>
  );
}
