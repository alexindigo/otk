// SPDX-License-Identifier: LGPL-3.0-only
import type { ActionControl } from "@otk/client";
import { createEffect, For, onCleanup, Show } from "solid-js";
import { WorkLogIcon } from "./ChromeIcons.tsx";
import { MetaItem, MetaRow } from "./ChromeMeta.tsx";
import { type WorkRuns, workSegmentKey } from "./work-log.ts";
import ActionButton from "./ActionButton.tsx";
import { location } from "./selection.ts";
import TimeText from "./TimeText.tsx";
import "./WorkStrip.css" with { type: "text" };

/** One native control; segments are pointer targets, not extra tab stops. */
export default function WorkStrip(props: {
  runs: WorkRuns;
  shown: boolean;
  inline?: boolean;
  action(run?: string): ActionControl;
  onFeedback?: Parameters<typeof ActionButton>[0]["onFeedback"];
}): import("solid-js").Element {
  createEffect(() => props.runs, (runs) => {
    const release = runs.retainTime();
    if (release) onCleanup(release);
  });
  return (
    <ActionButton
      location={location({
        current: props.shown,
        value: "true",
        class: props.inline ? "otk-work-strip is-inline" : "otk-work-strip",
      })}
      label={props.runs.summary}
      action={props.action()}
      onFeedback={props.onFeedback}
      hitAction={(event) => {
        const target = event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-run]")
          : null;
        return props.action(
          event instanceof MouseEvent && event.detail !== 0
            ? target?.dataset.run
            : props.runs.failed[0]?.key,
        );
      }}
    >
      <WorkLogIcon />
      <span class="otk-control-label">Work log</span>
      <Show when={props.runs.segments.length}>
        <span
          class="otk-work-strip-track"
          aria-hidden="true"
          style={{ "--work-segments": props.runs.segments.length }}
        >
          <For each={props.runs.segments} keyed={workSegmentKey}>
            {(segment) => (
              <span
                class={[
                  "otk-work-strip-segment",
                  `is-${segment().lane}`,
                  segment().paint,
                ]}
                data-run={segment().run}
                title={segment().title}
                style={{
                  "--work-weight": segment().weightMs,
                  "--work-agent-color": segment().swatch,
                }}
              />
            )}
          </For>
        </span>
        <MetaRow class="otk-work-strip-summary">
          <Show
            when={props.runs.live}
            fallback={
              <MetaItem rank={1}>
                {props.runs.actionText}
                <Show when={props.runs.failedText}>
                  <span class="otk-work-strip-failed">
                    {props.runs.failedText}
                  </span>
                </Show>
              </MetaItem>
            }
          >
            {(run) => (
              <>
                <span class="otk-control-label" title={run().label}>
                  {run().label}
                </span>
                <MetaItem rank={1}>
                  <TimeText time={props.runs.liveElapsed()!} />
                </MetaItem>
              </>
            )}
          </Show>
        </MetaRow>
      </Show>
    </ActionButton>
  );
}
