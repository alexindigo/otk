// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActionControl,
  ExecutionIndicator,
  PendingTaskMember,
} from "@otk/client";
import { Show } from "solid-js";
import NoticeFrame from "./NoticeFrame.tsx";
import ExecutionStatus, {
  effectiveExecutionStatus,
} from "./ExecutionStatus.tsx";
import ActionButton from "./ActionButton.tsx";
import "./ExecutionNotice.css" with { type: "text" };

export function WaitingExecutionNotice(props: {
  member: PendingTaskMember;
  fact?: string;
  cancel: ActionControl;
  retry: ActionControl;
}) {
  const failed = () => props.member.phase === "failed";
  const ready = () => props.member.phase === "ready";
  const label = () => props.member.label;
  return (
    <NoticeFrame>
      <div class="otk-execution-notice">
        <ExecutionStatus
          status={failed() ? "error" : ready() ? "ready" : "starting"}
          word={failed()
            ? `Couldn't start ${label()}`
            : ready()
            ? `${label()} is running`
            : `Starting ${label()}...`}
          meta={failed()
            ? `${
              props.member.reason ?? "The container is unavailable."
            } Nothing ran on the host.`
            : ready()
            ? "Opening the session"
            : [props.fact, "The session opens when it's ready."].filter(Boolean)
              .join(". ")}
        />
        <div class="otk-execution-notice-actions">
          <Show when={!ready()}>
            <ActionButton
              action={props.cancel}
              class={failed()
                ? "otk-action-compact"
                : "otk-action-compact otk-action-surfaced"}
              tooltip="Cancel session creation"
            >
              Cancel
            </ActionButton>
            <Show when={failed()}>
              <ActionButton
                action={props.retry}
                class="otk-action-compact"
                appearance="primary"
                tooltip="Retry the same session creation"
              >
                Retry
              </ActionButton>
            </Show>
          </Show>
        </div>
      </div>
    </NoticeFrame>
  );
}

export function StoppedExecutionNotice(
  props: { owner: ExecutionIndicator; start: ActionControl },
) {
  return (
    <NoticeFrame>
      <div class="otk-execution-notice">
        <ExecutionStatus
          status={effectiveExecutionStatus(
            props.owner.status ?? "stopped",
            props.owner.drain,
          )}
          word={`${props.owner.name} is stopped`}
          meta="Its history is kept here."
        />
        <ActionButton
          action={props.start}
          class="otk-action-compact otk-action-surfaced"
          tooltip="Start the session's container"
        >
          Start
        </ActionButton>
      </div>
    </NoticeFrame>
  );
}

export function DraftSessionNotice(props: {
  message: string;
  discard?: ActionControl;
}) {
  return (
    <NoticeFrame>
      <div class="otk-execution-notice">
        <span>{props.message}</span>
        <Show when={props.discard}>
          {(discard) => (
            <div class="otk-execution-notice-actions">
              <ActionButton
                action={discard()}
                class="otk-action-compact"
                tooltip="Discard this draft session"
              >
                Discard
              </ActionButton>
            </div>
          )}
        </Show>
      </div>
    </NoticeFrame>
  );
}
