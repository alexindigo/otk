// SPDX-License-Identifier: LGPL-3.0-only
import { runStatusFeedback } from "@otk/client";
import type { RunStatus } from "@otk/protocol";
import { Show } from "solid-js";
import FeedbackStatus from "./FeedbackStatus.tsx";

export default function ReplyRunStatus(props: {
  status?: RunStatus;
  openWork?(): void;
}) {
  return (
    <Show when={runStatusFeedback(props.status, props.openWork)}>
      {(feedback) => <FeedbackStatus feedback={feedback()} fullReason />}
    </Show>
  );
}
