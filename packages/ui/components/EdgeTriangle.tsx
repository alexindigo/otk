// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import ButtonFace from "./ButtonFace.tsx";
import Icon from "./Icon.tsx";
import "./EdgeTriangle.css" with { type: "text" };

/** Unavailable navigation has no control; the caller owns reserved space. */
export default function EdgeTriangle(props: {
  direction: "previous" | "next";
  visible: boolean;
  onClick(): void;
}) {
  return (
    <Show when={props.visible}>
      <ButtonFace
        type="button"
        class="otk-icon-button otk-edge-triangle"
        data-direction={props.direction}
        aria-label={props.direction === "next"
          ? "Next tasks"
          : "Previous tasks"}
        help={props.direction === "next"
          ? "Later tasks - scroll the task strip right."
          : "Earlier tasks - scroll the task strip left."}
        onClick={() => props.onClick()}
      >
        <Icon>
          <path
            d={props.direction === "next"
              ? "M7.5 4.5L16.5 12L7.5 19.5Z"
              : "M16.5 4.5L7.5 12L16.5 19.5Z"}
            fill="currentColor"
            stroke="none"
          />
        </Icon>
      </ButtonFace>
    </Show>
  );
}
