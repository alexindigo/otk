// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { QuestionTranscriptTurn, TranscriptReply } from "@otk/client";
import Message from "./Message.tsx";
import { QuestionCallRecord } from "./QuestionAnswers.tsx";
import { isSettledQuestion } from "./question-answers.ts";
import {
  questionSliceFooterProps,
  questionSliceIsTailRun,
  questionTurnLeadingWork,
} from "./turn-path-collapse.ts";
import type { WorkRuns } from "./work-log.ts";
import "./QuestionTurnMessages.css" with { type: "text" };

export default function QuestionTurnMessages(props: {
  turns: readonly QuestionTranscriptTurn[];
  isTailRun?: boolean;
  fullSegments?: readonly TranscriptReply["segments"][number][];
  sliceWork?: (turn: QuestionTranscriptTurn) => WorkRuns | undefined;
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
  const replyIsTailRun = () => props.isTailRun !== false;
  return (
    <For each={props.turns} keyed={(turn) => turn.boundary.firstID}>
      {(turn, index) => {
        const settledCalls = () => turn().questions.filter(isSettledQuestion);
        const sliceIsTailRun = () =>
          questionSliceIsTailRun(
            replyIsTailRun(),
            index(),
            props.turns.length,
          );
        return (
          <Message
            {...props.messageProps}
            {...questionSliceFooterProps(
              props.replyFooter,
              replyIsTailRun(),
              index(),
              props.turns.length,
            )}
            {...questionTurnLeadingWork(
              index(),
              props,
              `question-turn:${turn().boundary.firstID}`,
            )}
            isTailRun={sliceIsTailRun()}
            stepWork={props.sliceWork?.(turn())}
            fullSegments={props.fullSegments}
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
