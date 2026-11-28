// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { For, Show } from "solid-js";
import type {
  PermissionActivity as Activity,
  PermissionActivityPage,
} from "@otk/protocol";
import PermissionSummary from "./PermissionSummary.tsx";
import "./PermissionActivity.css" with { type: "text" };
import Clock from "./Clock.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";
import { errorFeedback, type FailureValue, presentFailure } from "@otk/client";

const action = (entry: Activity) =>
  entry.reply === "reject"
    ? "Reject"
    : entry.reply === "always"
    ? "Allow always"
    : "Allow once";
export default function PermissionActivity(props: {
  server?: string;
  value: PermissionActivityPage & { loading: boolean; error?: FailureValue };
  title(sessionID: string): string;
  onMore(): Promise<void>;
  onRetry(): Promise<void>;
}) {
  return (
    <ScrollRegion
      as="section"
      class="otk-permission-activity"
      aria-label="Permission activity"
    >
      <FeedbackStatus
        feedback={props.value.error
          ? {
            kind: "info",
            text: "Activity unavailable",
            action: {
              label: "Retry activity",
              description: "Permission activity - retry loading these events.",
              run: () => void props.onRetry(),
            },
          }
          : props.value.loading
          ? { kind: "pending", text: "Loading activity..." }
          : undefined}
      />
      <Show
        when={!props.value.loading && !props.value.entries.length &&
          !props.value.error}
      >
        <p class="otk-muted">Permission replies will appear here.</p>
      </Show>
      <ol class="otk-activity-list">
        <For
          each={props.value.entries}
          keyed={(entry) => entry.id}
        >
          {(entry) => (
            <li class="otk-activity-entry" data-activity={entry().id}>
              <header>
                <strong>
                  {entry().source === "auto" ? "Auto" : "Manual"} ·{" "}
                  {action(entry())}
                </strong>
                <Clock at={entry().time} />
              </header>
              <p class="otk-muted">{props.title(entry().request.sessionID)}</p>
              <Show when={entry().rule}>
                {(rule) => (
                  <p
                    class="otk-muted"
                    {...tooltip(
                      rule().id
                        ? `Deciding ${rule().scope}: ${rule().id}`
                        : undefined,
                    )}
                  >
                    {rule().scope === "project"
                      ? "Project auto-accept"
                      : `Session auto-accept: ${
                        props.title(rule().id ?? entry().request.sessionID)
                      }`}
                  </p>
                )}
              </Show>
              <PermissionSummary
                request={entry().request}
                server={props.server}
                occurrence={entry().id}
              />
              <Show
                when={entry().outcome === "failed"}
                fallback={
                  <p class="otk-muted">
                    {entry().outcome === "confirmed"
                      ? (entry().reply === "reject" ? "Rejected" : "Allowed")
                      : "Reply started; outcome not confirmed"}
                  </p>
                }
              >
                <FeedbackStatus
                  compact
                  feedback={entry().failure
                    ? presentFailure(entry().failure!, {
                      surface: "record",
                      view: entry().failure!.facts?.target,
                    })
                    : errorFeedback("The response could not be sent", {
                      actionLabel: "Sending permission response",
                      target: {
                        sessionID: entry().request.sessionID,
                        label: props.title(entry().request.sessionID),
                      },
                      recovery: "Review this request before trying again",
                    })}
                />
              </Show>
              <Show when={entry().message}>
                <p>{entry().message}</p>
              </Show>
            </li>
          )}
        </For>
      </ol>
      <Show when={props.value.before && !props.value.loading}>
        <button
          {...tooltip(
            "Earlier activity - load the previous page of permission events.",
          )}
          type="button"
          onClick={() => void props.onMore()}
        >
          Load earlier activity
        </button>
      </Show>
    </ScrollRegion>
  );
}
