// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { QuestionTranscriptTurn } from "@otk/client";
import Message from "./Message.tsx";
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
      {(turn, index) => (
        <>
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
            endContent={
              <Show when={turn().questions.length > 0}>
                <div class="otk-message-content otk-question-record">
                  <For each={turn().questions}>
                    {(call) => (
                      <For each={call.questions}>
                        {(question) => (
                          <div class="otk-question-record-entry">
                            <p>{question.text}</p>
                            <ul>
                              <For each={question.options}>
                                {(option) => (
                                  <li>
                                    <span>{option.label}</span>
                                    {option.description
                                      ? ` - ${option.description}`
                                      : ""}
                                  </li>
                                )}
                              </For>
                            </ul>
                          </div>
                        )}
                      </For>
                    )}
                  </For>
                </div>
              </Show>
            }
          />
          <For each={turn().answers} keyed={(answer) => answer.id}>
            {(answer) => (
              <Message
                {...props.messageProps}
                message={answer()}
                articleLabel="Answer to question"
                answerLabel="Answer to question"
                queued={false}
                readOnly
              />
            )}
          </For>
        </>
      )}
    </For>
  );
}
