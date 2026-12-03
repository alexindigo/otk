// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, For } from "solid-js";

export interface ComposerDock {
  id: string;
  render(): Element;
}

export default function ComposerTakeover(props: {
  composer: Element;
  docks: readonly ComposerDock[];
}) {
  return (
    <div class="otk-composer-slot">
      {props.composer}
      <For each={props.docks} keyed={(dock) => dock.id}>
        {(dock) => dock().render()}
      </For>
    </div>
  );
}
