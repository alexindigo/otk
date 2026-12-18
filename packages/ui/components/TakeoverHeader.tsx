// SPDX-License-Identifier: LGPL-3.0-only
import "./TakeoverHeader.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import DotRail from "./DotRail.tsx";
import StatusLight from "./StatusLight.tsx";
import { useComposer } from "../registries/composer.tsx";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import {
  type AttentionRequest,
  type EntityStateStore,
  lamp,
  lampRunning,
} from "@otk/client";
export interface TakeoverHeading {
  title: string;
  entityKey: string;
  entities?: EntityStateStore;
  where?: string;
  childTitle?: string;
  detail?: string;
}
export default function TakeoverHeader(
  props: {
    request: AttentionRequest;
    heading: TakeoverHeading;
    topic?: Element;
    trigger?: Element;
    compact?: boolean;
  },
) {
  const draftKept = useComposer();
  const session = useOptionalSessionPorts();
  return (
    <div class="otk-takeover-heading">
      <div class="otk-takeover-header">
        <StatusLight
          state={lamp(
            props.heading.entities ?? session?.entities?.(),
            props.heading.entityKey,
          )}
          running={lampRunning(
            props.heading.entities ?? session?.entities?.(),
            props.heading.entityKey,
          )}
        />
        <h2
          class="otk-control-label"
          title={props.heading.detail ?? props.heading.title}
        >
          {props.heading.title}
        </h2>
        {props.topic}
        <Show when={props.heading.childTitle}>
          <span
            class="otk-permission-child otk-control-label"
            title={props.heading.childTitle}
          >
            From {props.heading.childTitle}
          </span>
        </Show>
        <div class={["otk-takeover-end", { "is-compact": props.compact }]}>
          <Show when={draftKept()}>
            <span class="otk-draft-kept otk-control-label">
              Your draft is kept
            </span>
          </Show>
          <Show when={props.heading.where}>
            <span
              class="otk-takeover-where otk-control-label"
              title={props.heading.where}
            >
              {props.heading.where}
            </span>
          </Show>
          {props.trigger}
        </div>
      </div>
      <Show when={!props.compact}>
        <DotRail
          class="otk-takeover-signal"
          variant="arrival"
          request={props.request}
        />
      </Show>
    </div>
  );
}
