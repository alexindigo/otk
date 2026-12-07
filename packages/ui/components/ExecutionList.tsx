// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, Show } from "solid-js";
import "./ExecutionList.css" with { type: "text" };

export default function ExecutionList(props: {
  label: string;
  scopeLabel: string;
  showStatus: boolean;
  children: Element;
}) {
  return (
    <div
      class="otk-execution-list"
      role="table"
      aria-label={props.label}
      data-status-column={props.showStatus || undefined}
    >
      <div class="otk-execution-row otk-execution-columns" role="row">
        <span role="columnheader">{props.scopeLabel}</span>
        <span role="columnheader">New sessions run on</span>
        <Show when={props.showStatus}>
          <span role="columnheader">Container</span>
        </Show>
      </div>
      {props.children}
    </div>
  );
}

export function ExecutionRow(props: {
  name: string;
  subordinate?: boolean;
  inset?: boolean;
  target: Element;
  status?: Element;
  actions?: Element;
  followup?: Element;
}) {
  return (
    <div
      class="otk-execution-row"
      role="row"
      data-subordinate={props.subordinate || undefined}
      data-inset={props.inset || undefined}
    >
      <span
        class="otk-control-label otk-execution-name"
        role="rowheader"
        title={props.name}
      >
        {props.name}
      </span>
      <div class="otk-execution-target" role="cell">{props.target}</div>
      <div class="otk-execution-state" role="cell">{props.status}</div>
      <div class="otk-execution-actions" role="cell">{props.actions}</div>
      <Show when={props.followup}>
        <div class="otk-execution-followup" role="cell">{props.followup}</div>
      </Show>
    </div>
  );
}
