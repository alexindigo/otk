// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, For, Show } from "solid-js";
import type { TimeText as Value } from "@otk/client";
import "./TimeText.css" with { type: "text" };

/** The semantic element is shared; callers keep their own clock and scope. */
export function TimeFace(props: {
  datetime?: string;
  class?: string | (string | undefined)[];
  title?: string;
  tone?: "default" | "muted";
  label?: string;
  recordTime?: string;
  children: Element;
}): Element {
  return (
    <time
      class={props.class}
      datetime={props.datetime}
      data-tone={props.tone}
      aria-label={props.label}
      title={props.title}
      data-record-time={props.recordTime}
    >
      {props.children}
    </time>
  );
}

/** Structured elapsed or remaining text, with its natural accessible name. */
export default function TimeText(
  props: {
    time: Value;
    class?: string;
    title?: string;
    suffix?: string;
    prefix?: string;
    tone?: "default" | "muted";
  },
): Element {
  return (
    <TimeFace
      class={["otk-time", props.class]}
      datetime={props.time.iso}
      tone={props.tone}
      label={props.prefix
        ? `${props.prefix}: ${props.time.spoken}`
        : props.time.spoken}
      title={props.title}
    >
      <Show when={props.prefix}>
        {(prefix) => <span aria-hidden="true">{`${prefix()} `}</span>}
      </Show>
      <Show
        when={props.time.word}
        fallback={
          <For
            each={props.time.parts}
            keyed={(part) => part.unit}
          >
            {(part, index) => (
              <>
                {index() ? " " : ""}
                <span class="otk-time-part">
                  <span class="otk-time-value">{part().value}</span>
                  <span class="otk-time-unit" data-unit={part().unit}>
                    <span>{part().unit}</span>
                  </span>
                </span>
              </>
            )}
          </For>
        }
      >
        <span class="otk-time-value">{props.time.word}</span>
      </Show>
      <Show when={props.suffix}>
        {(suffix) => <span aria-hidden="true">{` ${suffix()}`}</span>}
      </Show>
    </TimeFace>
  );
}
