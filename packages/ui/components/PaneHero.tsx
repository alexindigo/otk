// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, Show } from "solid-js";
import { DotSignal } from "./LiveLink.tsx";
import "./PaneHero.css" with { type: "text" };

/** Named grid tracks keep the landing states aligned without empty text. */
export default function PaneHero(props: {
  context?: string;
  title: string;
  signal: "loading" | "rest";
  readout: string;
  action?: Element;
}): Element {
  return (
    <div class="otk-pane-hero" data-signal={props.signal}>
      <Show when={props.context}>
        {(context) => (
          <p class="otk-pane-hero-context otk-control-label" title={context()}>
            {context()}
          </p>
        )}
      </Show>
      <h1 class="otk-pane-hero-title otk-control-label" title={props.title}>
        {props.title}
      </h1>
      <div class="otk-pane-hero-signal">
        <DotSignal moving={props.signal === "loading"} field />
      </div>
      <p
        class="otk-pane-hero-readout otk-control-label"
        role="status"
        title={props.readout}
      >
        {props.readout}
      </p>
      <Show when={props.action}>
        <div class="otk-pane-hero-action">{props.action}</div>
      </Show>
    </div>
  );
}
