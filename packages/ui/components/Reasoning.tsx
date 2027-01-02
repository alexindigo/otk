// SPDX-License-Identifier: LGPL-3.0-only
import "./Reasoning.css" with { type: "text" };
import { Show } from "solid-js";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import type { Part } from "@otk/protocol";
import { segmentTime } from "@otk/client";
import TimeText from "./TimeText.tsx";
import Blocks from "./Blocks.tsx";
import ActivityIndicator from "./ActivityIndicator.tsx";
import { TreeItem, TreeNode } from "./Tree.tsx";
import { ActivityIcon } from "./ChromeIcons.tsx";
import Disclosure from "./Disclosure.tsx";
export default function Reasoning(
  props: {
    part: Extract<Part, { kind: "reasoning" }>;
    mode: "show" | "hide";
    live?: boolean;
    conceal?: boolean;
  },
) {
  const identify = transcriptDisclosureIdentity();
  const hasContent = () =>
    !!(props.part.title || props.part.blocks.length ||
      props.part.pending?.text);
  const heading = () => {
    if (props.part.pending?.from === 0) return;
    const first = props.part.blocks[0];
    return first?.b === "paragraph" && first.inline.length === 1 &&
        first.inline[0].i === "strong"
      ? first.inline[0].inline.filter((item) => item.i === "text").map((item) =>
        item.text
      ).join("")
      : undefined;
  };
  const pending = () => {
    const pending = props.part.pending;
    return pending && heading()
      ? { ...pending, from: pending.from - 1 }
      : pending;
  };
  const title = () => props.part.title || heading();
  const thinking = () =>
    props.live === true && props.part.time.end === undefined;
  const duration = () => segmentTime(props.part.time);
  function Heading() {
    return (
      <>
        {thinking() ? "Thinking..." : duration() ? "Thought for" : "Thought"}
        <Show when={duration()}>
          {(time) => (
            <>
              {" "}
              <TimeText time={time()} />
            </>
          )}
        </Show>
      </>
    );
  }
  return (
    <Disclosure
      tooltip="Reasoning - show or hide the agent's recorded reasoning."
      kind="reasoning"
      identity={identify()}
      input={{ category: "reasoning", prefs: () => ({ thinking: props.mode }) }}
      variant="label"
      class="otk-reasoning-heading"
      label="Thought"
      labelContent={() => <Heading />}
      hasContent={hasContent}
      lead={() => (
        <Show
          when={thinking()}
          fallback={<ActivityIcon />}
        >
          <ActivityIndicator small decorative />
        </Show>
      )}
      layout={({ trigger, region, open, frame }) => (
        <section class={["otk-reasoning", { "is-open": open() }]}>
          <TreeNode
            class="otk-reasoning-row"
            ref={frame}
            trigger={{ variant: "span", element: trigger, hasBox: hasContent }}
            bodyVisible={open()}
            region={region}
          />
        </section>
      )}
    >
      {() => (
        <TreeItem last>
          <TreeNode
            header={() => (
              <div class="otk-reasoning-body">
                <Show when={title()}>
                  <strong>{title()}</strong>
                </Show>
                <Blocks
                  blocks={heading()
                    ? props.part.blocks.slice(1)
                    : props.part.blocks}
                  pending={pending()}
                  settledMarkdown
                  conceal={props.conceal}
                />
              </div>
            )}
          />
        </TreeItem>
      )}
    </Disclosure>
  );
}
