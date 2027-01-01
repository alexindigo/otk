// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { QuestionTranscriptTurn } from "@otk/client";
import Message from "./Message.tsx";
import { isSettledQuestion } from "./question-answers.ts";
import { questionSliceSpine } from "./turn-path.ts";
import { questionTurnLeadingWork } from "./turn-path-collapse.ts";

export default function QuestionTurnMessages(props: {
  turns: readonly QuestionTranscriptTurn[];
  isTailRun?: boolean;
  connectAbove?: boolean;
  connectBelow?: boolean;
  settledSteps?: boolean;
  inSilentFold?: boolean;
  completion?: ComponentProps<typeof Message>["completion"];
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
        const slice = () =>
          questionSliceSpine({
            index: index(),
            count: props.turns.length,
            parentIsTailRun: props.isTailRun,
            connectAbove: props.connectAbove,
            connectBelow: props.connectBelow,
          });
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
            isTailRun={slice().isTailRun}
            connectAbove={slice().connectAbove}
            connectBelow={slice().connectBelow}
            settledSteps={props.settledSteps}
            inSilentFold={props.inSilentFold}
            completion={slice().isTailRun ? props.completion : undefined}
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
