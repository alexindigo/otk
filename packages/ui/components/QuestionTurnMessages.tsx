// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { QuestionTranscriptTurn } from "@otk/client";
import Message from "./Message.tsx";
import { QuestionCallRecord } from "./QuestionAnswers.tsx";
import { isSettledQuestion } from "./question-answers.ts";
import { questionTurnLeadingWork } from "./turn-path-collapse.ts";
import "./QuestionTurnMessages.css" with { type: "text" };

export default function QuestionTurnMessages(props: {
  turns: readonly QuestionTranscriptTurn[];
  leadingOwner?: string;
  leadingStops?: ComponentProps<typeof Message>["leadingStops"];
  renderLeadingRows?: ComponentProps<typeof Message>["renderLeadingRows"];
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
        const settledCalls = () => turn().questions.filter(isSettledQuestion);
        return (
          <Message
            {...props.messageProps}
            {...(index() === props.turns.length - 1 ? props.replyFooter : {})}
            {...questionTurnLeadingWork(
              index(),
              props,
              `question-turn:${turn().boundary.firstID}`,
            )}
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
