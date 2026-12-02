// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import {
  ownedAction,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import ActionButton from "./ActionButton.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { Show } from "solid-js";

/** Image-local intents use the same action and feedback owner as other controls. */
export default function ImageAction(props: {
  label: string;
  description: string;
  class?: string;
  id?: string;
  selected?: boolean;
  enabled?: boolean;
  run(): unknown;
  shown?(): boolean;
  ref?(element: HTMLElement): void;
  children: Element;
}) {
  const report = useOperationReporter();
  const action = ownedAction(props.label, () => props.run(), {
    description: props.description,
    enabled: () => props.enabled !== false,
  });
  const control = useCommandPorts().commands.control(
    action.commandId,
    undefined,
    {
      target: { label: props.label },
      shown: () => props.shown?.() ?? true,
      unshown: "The image action did not finish.",
      recovery: "Try the image action again.",
    },
  );
  return (
    <ActionButton
      id={props.id}
      ref={props.ref}
      label={props.label}
      action={control}
      onFeedback={(outcome) => report(outcome.feedback)}
      class={props.class}
      attributes={props.selected !== undefined
        ? { "data-otk-selection": "horizontal" }
        : undefined}
      selection={props.selected === undefined ? undefined : selection({
        selected: props.selected,
        kind: "pressed",
        class: props.class,
      })}
    >
      <Show when={props.selected !== undefined} fallback={props.children}>
        <SelectionContent>{props.children}</SelectionContent>
      </Show>
    </ActionButton>
  );
}
