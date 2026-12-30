// SPDX-License-Identifier: LGPL-3.0-only
import "./EditorPlaceholder.css" with { type: "text" };
import { createUniqueId, type Element } from "solid-js";

/** Native inputs use `placeholder`. Model-drawn editors keep the hint beside the document. */
export default function EditorPlaceholder(props: {
  text: string;
  empty: boolean;
  class?: string;
  children(descriptionID: string): Element;
}): Element {
  const id = createUniqueId();
  return (
    <div class={["otk-editor-placeholder", props.class]}>
      <div class="otk-editor-placeholder-content">{props.children(id)}</div>
      <span
        id={id}
        class="otk-editor-placeholder-hint"
        aria-hidden="true"
        hidden={!props.empty}
      >
        {props.text}
      </span>
    </div>
  );
}
