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
} from "@otk/client";
export default function TakeoverHeader(
  props: {
    request: AttentionRequest;
    title: string;
    entityKey: string;
    entities?: EntityStateStore;
    where?: string;
    topic?: Element;
    childTitle?: string;
    detail?: string;
    trigger?: Element;
  },
) {
  const draftKept = useComposer();
  const session = useOptionalSessionPorts();
  return (
    <div class="otk-takeover-heading">
      <div class="otk-takeover-header">
        <StatusLight
          state={lamp(
            props.entities ?? session?.entities?.(),
            props.entityKey,
          )}
        />
        <h2 class="otk-control-label" title={props.detail ?? props.title}>
          {props.title}
        </h2>
        {props.topic}
        <Show when={props.childTitle}>
          <span
            class="otk-permission-child otk-control-label"
            title={props.childTitle}
          >
            From {props.childTitle}
          </span>
        </Show>
        <div class="otk-takeover-end">
          <Show when={draftKept()}>
            <span class="otk-draft-kept otk-control-label">
              Your draft is kept
            </span>
          </Show>
          <Show when={props.where}>
            <span
              class="otk-takeover-where otk-control-label"
              title={props.where}
            >
              {props.where}
            </span>
          </Show>
          {props.trigger}
        </div>
      </div>
      <DotRail
        class="otk-takeover-signal"
        variant="arrival"
        request={props.request}
      />
    </div>
  );
}
