// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./TakeoverHeader.css" with { type: "text" };
import { Show } from "solid-js";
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
    childTitle?: string;
    detail?: string;
    collapsed?: boolean;
    onCollapse?(collapsed: boolean): void;
  },
) {
  const hasComposer = useComposer();
  const session = useOptionalSessionPorts();
  return (
    <header class="otk-takeover-header">
      <StatusLight
        state={lamp(
          props.entities ?? session?.entities?.(),
          props.entityKey,
        )}
      />
      <h2 title={props.detail}>{props.title}</h2>
      <Show when={props.where}>
        <span class="otk-takeover-where">{props.where}</span>
      </Show>
      <Show when={props.childTitle}>
        <span class="otk-permission-child">From {props.childTitle}</span>
      </Show>
      <Show when={hasComposer()}>
        <span class="otk-draft-kept">Your draft is kept</span>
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
    </header>
  );
}
