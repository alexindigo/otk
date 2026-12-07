// SPDX-License-Identifier: LGPL-3.0-only
import DotRail from "./DotRail.tsx";
import { Show } from "solid-js";
import type { ComposerLinkState } from "@otk/protocol";

/** 2.78: decorative link from the session title to its work pills. Motion is
 * CSS only and follows `state`; the pills carry the accessible meaning. */
export default function LiveLink(props: { state: ComposerLinkState }) {
  return (
    <Show when={props.state !== "none"}>
      <DotSignal moving={props.state === "running"} />
    </Show>
  );
}

/** Shared decorative pattern, independent of the reason the light moves. */
export function DotSignal(props: { moving: boolean; field?: boolean }) {
  return (
    <DotRail
      class="otk-live-link"
      lightClass="otk-live-link-light"
      field={props.field}
      state={props.moving ? "running" : "idle"}
    />
  );
}
