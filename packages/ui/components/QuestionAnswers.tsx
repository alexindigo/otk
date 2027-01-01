// SPDX-License-Identifier: LGPL-3.0-only
import "./QuestionAnswers.css" with { type: "text" };
import { type Element, For, Show } from "solid-js";
import type { QuestionCall } from "@otk/protocol";
import Clock from "./Clock.tsx";
import { QuestionIcon } from "./ChromeIcons.tsx";
import { MessageBodyFrame } from "./Message.tsx";
import { TurnPathBody, TurnPathPin } from "./TurnPath.tsx";
import {
  type QuestionAnswer,
  questionCallAnswers,
} from "./question-answers.ts";

export function QuestionSpine() {
  return (
    <TurnPathPin>
      <span class="otk-question-spine-glyph" role="img" aria-label="Question">
        <QuestionIcon class="otk-question-spine-icon" />
      </span>
    </TurnPathPin>
  );
}

/** One presentation of question → answer pairs, wherever answers are shown. */
export default function QuestionAnswers(
  props: { items: readonly QuestionAnswer[] },
): Element {
  return (
    <dl class="otk-question-answers">
      <For each={props.items} keyed={false}>
        {(item) => (
          <div class="otk-question-exchange">
            <dt class="otk-message-content otk-question-exchange-prompt">
              <Show when={item().topic}>
                {(topic) => (
                  <span class="otk-question-pair-heading">{topic()}</span>
                )}
              </Show>
              <p>{item().question}</p>
            </dt>
            <dd
              class={item().answered === false
                ? "otk-question-exchange-status"
                : "otk-question-exchange-reply"}
            >
              <Show when={item().answered !== false} fallback={item().answer}>
                <MessageBodyFrame user>{item().answer}</MessageBodyFrame>
                <Show when={item().at}>
                  {(at) => (
                    <Clock at={at()} class="otk-question-exchange-meta" />
                  )}
                </Show>
              </Show>
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

/** A recorded call owns one bead, even when it contains multiple exchanges. */
export function QuestionCallRecord(props: {
  call: QuestionCall;
  first?: boolean;
  last?: boolean;
  tailGap?: "message";
}): Element {
  return (
    <div
      class={[
        "otk-question-path otk-question-call-record otk-turn-path-row",
        {
          "is-first": props.first ?? true,
          "is-last": props.last ?? true,
          "is-tail-message": props.tailGap === "message",
        },
      ]}
      role="group"
      aria-label="Question record"
    >
      <QuestionSpine />
      <TurnPathBody>
        <QuestionAnswers items={questionCallAnswers(props.call)} />
      </TurnPathBody>
    </div>
  );
}
