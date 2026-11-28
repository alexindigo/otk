// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import { DotSignal } from "./LiveLink.tsx";
import "./PaneHero.css" with { type: "text" };

/** One fixed set of rows, even when loading resolves without content. */
export default function PaneHero(props: {
  context?: string;
  title: string;
  signal: "loading" | "rest";
  readout: string;
}): Element {
  return (
    <div class="otk-pane-hero" data-signal={props.signal}>
      <p class="otk-pane-hero-context otk-control-label" title={props.context}>
        {props.context}
      </p>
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
    </div>
  );
}
