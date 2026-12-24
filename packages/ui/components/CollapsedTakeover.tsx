// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AttentionRequest,
  attentionRequestKind,
  type EntityStateStore,
  type Feedback,
} from "@otk/client";
import { For, Show } from "solid-js";
import { NativeQuestionDismiss } from "./RequestDismiss.tsx";
import Takeover from "./surface/Takeover.tsx";
import ActionButton from "./ActionButton.tsx";
import { requestControl } from "./collapsed-request.ts";

export default function CollapsedTakeover(props: {
  request: AttentionRequest;
  entities?: EntityStateStore;
  feedback?: Feedback;
  dismissDisabled?: boolean;
  resolvedAbsent?: { input: string[] };
  onShow?(): void;
  onDismiss?(): void;
}) {
  function heading() {
    const request = props.request;
    if ("owner" in request) {
      return {
        title: request.title,
        entityKey: request.owner.kind === "session"
          ? `session:${request.owner.sessionID}`
          : `project:${request.owner.directory}`,
        entities: props.entities,
      };
    }
    return {
      title: "questions" in request
        ? request.questions[0]?.text ?? "Question"
        : request.title,
      entityKey: `session:${request.sessionID}`,
      entities: props.entities,
    };
  }
  return (
    <Takeover
      request={props.request}
      heading={heading}
      responseFeedback={props.resolvedAbsent
        ? {
          kind: "info",
          text: "This request ended before your answer reached the agent.",
        }
        : props.feedback}
      description={props.resolvedAbsent?.input.length
        ? () => (
          <For each={props.resolvedAbsent?.input}>
            {(text) => <div>{text}</div>}
          </For>
        )
        : undefined}
      collapsed={{
        label: props.resolvedAbsent
          ? "Resolved request"
          : `Pending ${attentionRequestKind(props.request)}`,
        controls: props.resolvedAbsent ? undefined : (
          <>
            <ActionButton
              class="otk-pill"
              action={requestControl(() => props.onShow?.())}
              tooltip="Pending request - show its response controls."
            >
              Show
            </ActionButton>
            <Show when={props.onDismiss}>
              {(dismiss) => (
                <NativeQuestionDismiss
                  disabled={props.dismissDisabled}
                  onDismiss={dismiss()}
                />
              )}
            </Show>
          </>
        ),
      }}
    />
  );
}
