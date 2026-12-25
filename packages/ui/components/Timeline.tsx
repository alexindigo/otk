// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./Timeline.css" with { type: "text" };
import { createEffect, createMemo, createSignal, Show } from "solid-js";
import {
  type CollectionState,
  type Feedback,
  olderPageVisible,
  type Selection,
  type TimelinePrompt,
} from "@otk/client";
import { useOperationReporter } from "../keyboard/context.tsx";
import { contextTarget } from "./context-target.ts";
import MessageFooter from "./MessageFooter.tsx";
import SidebarRow from "./SidebarRow.tsx";
import PaneState from "./PaneState.tsx";
import ProgressStatus from "./ProgressStatus.tsx";
import VirtualList from "./VirtualList.tsx";
import ChromeMeta, { MetaItem } from "./ChromeMeta.tsx";

function PromptRow(props: {
  prompt: TimelinePrompt;
  target: import("../features/transcript-context.tsx").ContentTarget;
  selected: boolean;
  onReveal(): void;
}) {
  const ref = contextTarget(() => ({ kind: "prompt", data: props.target }));
  return (
    <li>
      <SidebarRow
        tooltip="Prompt - jump to this message in the conversation."
        flat
        frame={{
          selected: props.selected,
          class: "otk-timeline-row",
          ref,
          attributes: { "data-timeline-prompt": props.prompt.id },
        }}
        action={{
          class: "otk-timeline-reveal",
          onClick: props.onReveal,
        }}
        label={
          <span class="otk-timeline-preview">
            {props.target.text || "Prompt"}
          </span>
        }
        meta={
          <>
            <Show when={props.prompt.queued}>
              <MetaItem rank={2}>
                <ChromeMeta class="otk-timeline-queued">Queued</ChromeMeta>
              </MetaItem>
            </Show>
            <MetaItem rank={1}>
              <MessageFooter
                whole
                intrinsic
                class="otk-timeline-trailing"
                at={props.prompt.time}
                actions={{ kind: "prompt", target: props.target }}
              />
            </MetaItem>
          </>
        }
      />
    </li>
  );
}

/** Data and callbacks only; the selected transcript remains owned by the shell. */
export default function Timeline(props: {
  session?: Selection;
  prompts: TimelinePrompt[];
  state?: CollectionState;
  error?: Feedback;
  exhausted: boolean;
  paging: boolean;
  directory?: string;
  preview(prompt: TimelinePrompt): string;
  onOlder(): Promise<void>;
  onReveal(messageID: string): Promise<void>;
}): import("solid-js").Element {
  const [selected, setSelected] = createSignal("");
  const report = useOperationReporter();
  const prompts = createMemo(() =>
    new Map(props.prompts.map((prompt) => [prompt.id, prompt]))
  );
  createEffect(() => props.session, () => {
    setSelected("");
  });
  const perform = async (action: () => Promise<void>) => {
    const target = props.session;
    try {
      await action();
    } catch (error) {
      report(error, {
        actionLabel: "Revealing prompt in conversation",
        target,
      });
    }
  };
  return (
    <section
      class="otk-timeline"
      aria-label="Timeline prompts"
      data-prompt-count={props.prompts.length}
    >
      <Show
        when={props.session}
        fallback={
          <PaneState
            class="otk-muted otk-empty"
            message="Open a session to see its prompts."
          />
        }
      >
        <Show
          when={props.error && !props.paging && props.prompts.length === 0}
        >
          <PaneState class="otk-muted otk-empty" feedback={props.error} />
        </Show>
        <Show
          when={olderPageVisible({
            state: props.state,
            failed: !!props.error,
            exhausted: props.exhausted,
          })}
        >
          <Show
            when={props.state !== "loading" && !props.paging}
            fallback={<ProgressStatus text="Loading prompts..." />}
          >
            <button
              {...tooltip(
                "Earlier prompts - load the previous page of this timeline.",
              )}
              type="button"
              class="otk-timeline-older"
              onClick={() => void perform(props.onOlder)}
            >
              Load earlier prompts
            </button>
          </Show>
        </Show>
        <Show
          when={props.error && !props.paging && props.prompts.length > 0}
        >
          <PaneState
            class="otk-muted"
            placement="flow"
            feedback={props.error}
          />
        </Show>
        <Show when={!props.error && props.state === "empty" && !props.paging}>
          <PaneState class="otk-muted otk-empty" message="No prompts yet." />
        </Show>
        <VirtualList
          keys={props.prompts.map((prompt) => prompt.id)}
          class="otk-timeline-list"
          label="Acquired prompts"
          samples={[{ role: "prompt", class: "otk-sidebar-row-grid" }]}
          role={() => "prompt"}
          overscan={0}
          retainExcluded={false}
          render={(key) => (
            <Show when={prompts().get(key)}>
              {(prompt) => {
                return (
                  <PromptRow
                    prompt={prompt()}
                    target={{
                      ...props.session,
                      messageID: prompt().id,
                      directory: props.directory,
                      text: props.preview(prompt()),
                      queued: prompt().queued,
                    }}
                    selected={selected() === prompt().id}
                    onReveal={() =>
                      void perform(async () => {
                        await props.onReveal(prompt().id);
                        setSelected(prompt().id);
                      })}
                  />
                );
              }}
            </Show>
          )}
        />
      </Show>
    </section>
  );
}
