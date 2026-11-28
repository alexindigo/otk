// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./TakeoverHeader.css" with { type: "text" };
import { type Element, Show } from "solid-js";
import StatusLight from "./StatusLight.tsx";
import { ChevronDownIcon } from "./ChromeIcons.tsx";
import { useComposer } from "../registries/composer.tsx";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import { type EntityStateStore, lamp } from "@otk/client";
export default function TakeoverHeader(
  props: {
    title: string;
    entityKey: string;
    entities?: EntityStateStore;
    where?: string;
    topic?: Element;
    childTitle?: string;
    detail?: string;
    collapsed?: boolean;
    onCollapse?(collapsed: boolean): void;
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
          <Show when={props.onCollapse}>
            <button
              type="button"
              class="otk-icon-button otk-takeover-collapse"
              aria-expanded={props.collapsed ? "false" : "true"}
              aria-label={props.collapsed
                ? "Show the question"
                : "Hide the question"}
              {...tooltip(
                `Pending request - ${
                  props.collapsed ? "show" : "hide"
                } its response controls.`,
              )}
              onClick={() => props.onCollapse?.(!props.collapsed)}
            >
              <ChevronDownIcon class="otk-takeover-chevron" />
            </button>
          </Show>
        </div>
      </div>
      <div class="otk-takeover-signal" aria-hidden="true">
        <i />
      </div>
    </div>
  );
}
