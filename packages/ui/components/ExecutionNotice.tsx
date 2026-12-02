// SPDX-License-Identifier: LGPL-3.0-only
import type { ExecutionIndicator, PendingTaskMember } from "@otk/client";
import { Show } from "solid-js";
import ComposerNotice from "./ComposerNotice.tsx";
import ExecutionStatus from "./ExecutionStatus.tsx";
import "./ExecutionNotice.css" with { type: "text" };

export function WaitingExecutionNotice(props: {
  member: PendingTaskMember;
  fact?: string;
  cancel(): void;
  retry(): void;
}) {
  const failed = () => props.member.phase === "failed";
  const ready = () => props.member.phase === "ready";
  const label = () => props.member.label;
  return <ComposerNotice>
    <div class="otk-execution-notice">
      <ExecutionStatus status={failed() ? "error" : ready() ? "ready" : "starting"}
        word={failed() ? `Couldn't start the ${label()} container` : ready() ? `The ${label()} container is running` : `Starting the ${label()} container...`}
        meta={failed() ? `${props.member.reason ?? "The container is unavailable."} Nothing ran on the host.` : ready() ? "Opening the session" : [props.fact, "The session opens when it's ready."].filter(Boolean).join(". ")} />
      <Show when={!ready()}><button type="button" onClick={props.cancel}>Cancel</button></Show>
      <Show when={failed()}><button type="button" class="otk-execution-retry" onClick={props.retry}>Retry</button></Show>
    </div>
  </ComposerNotice>;
}

export function StoppedExecutionNotice(props: { owner: ExecutionIndicator; start(): void }) {
  return <ComposerNotice>
    <div class="otk-execution-notice">
      <ExecutionStatus status={props.owner.status ?? "stopped"} word={`The ${props.owner.name} is stopped`} meta="Its history is kept here." />
      <button type="button" onClick={props.start}>Start</button>
    </div>
  </ComposerNotice>;
}
