// SPDX-License-Identifier: LGPL-3.0-only
import "./SessionError.css" with { type: "text" };
import { Show } from "solid-js";
import type { SessionFailurePlacement } from "@otk/client";
import FeedbackStatus from "./FeedbackStatus.tsx";

export default function SessionError(
  props: {
    record?: SessionFailurePlacement["sessionRecord"];
    onReveal?(messageID: string): void;
  },
) {
  return (
    <Show when={props.record}>
      {(record) => (
        <section
          class="otk-session-error"
          role={record().feedback.kind === "error" ? "alert" : "status"}
          data-error-revision={record().revision}
        >
          <FeedbackStatus
            feedback={record().feedback}
            onReveal={props.onReveal}
          />
        </section>
      )}
    </Show>
  );
}
