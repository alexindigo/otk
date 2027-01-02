// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { QuestionTranscriptTurn, TranscriptReply } from "@otk/client";
import { projectTurnActivity, type SessionActivityCut } from "@otk/client";
import { isAssistantTerminal } from "@otk/protocol";
import Message from "./Message.tsx";
import { isSettledQuestion } from "./question-answers.ts";
import { questionSliceSpine } from "./turn-path.ts";
import {
  questionSliceFooterProps,
  questionSliceIsTailRun,
  questionTurnLeadingWork,
} from "./turn-path-collapse.ts";
import type { WorkRuns } from "./work-log.ts";

export default function QuestionTurnMessages(props: {
  turns: readonly QuestionTranscriptTurn[];
  activityCut: SessionActivityCut;
  isActiveTurn: boolean;
  isTailRun?: boolean;
  connectAbove?: boolean;
  connectBelow?: boolean;
  settledSteps?: boolean;
  inSilentFold?: boolean;
  completion?: ComponentProps<typeof Message>["completion"];
  fullSegments?: readonly TranscriptReply["segments"][number][];
  sliceWork?: (
    turn: QuestionTranscriptTurn,
    isTailSlice: boolean,
  ) => WorkRuns | undefined;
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
        const slice = () =>
          questionSliceSpine({
            index: index(),
            count: props.turns.length,
            parentIsTailRun: replyIsTailRun(),
            connectAbove: props.connectAbove,
            connectBelow: props.connectBelow,
          });
        const sliceActivity = () =>
          projectTurnActivity(props.activityCut, {
            isActiveTurn: props.isActiveTurn,
            isTailSlice: sliceIsTailRun(),
            messageTerminal: isAssistantTerminal(turn().message),
            hasActiveRecord: false,
          });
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
            turnActivity={sliceActivity()}
            stepWork={props.sliceWork?.(turn(), sliceIsTailRun())}
            fullSegments={props.fullSegments}
            message={turn().message}
            segments={turn().segments}
            lastID={turn().boundary.lastID}
            connectAbove={slice().connectAbove}
            connectBelow={slice().connectBelow}
            settledSteps={props.settledSteps || !sliceIsTailRun()}
            inSilentFold={props.inSilentFold}
            completion={sliceIsTailRun() ? props.completion : undefined}
            turnTiming={turn().boundary.timing}
            articleLabel={turn().questions.length ? "Question" : "Continuation"}
            queued={false}
            control={(control) =>
              props.bindControl?.(
                turn().segments.map(({ messageID }) => messageID),
                control,
              )}
            questionCalls={settledCalls()}
          />
        );
      }}
    </For>
  );
}
