// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import {
  ownedAction,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import ActionButton from "./ActionButton.tsx";
import { ExclusiveSegment } from "./PreferenceControls.tsx";

type ImageIntent = {
  label: string;
  description: string;
  enabled?: boolean;
  run(): unknown;
  shown?(): boolean;
};

/** Bind an image-local intent to the shared command and feedback owner. */
function useImageAction(props: ImageIntent) {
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
  return { control, report };
}

export function ImageSegment(
  props: ImageIntent & { selected: boolean; class?: string; children: Element },
) {
  const { control, report } = useImageAction(props);
  return (
    <ExclusiveSegment
      class={props.class}
      label={props.label}
      selected={props.selected}
      action={control}
      onActionFeedback={(outcome) => report(outcome.feedback)}
    >
      {props.children}
    </ExclusiveSegment>
  );
}

/** Image-local intents use the same action and feedback owner as other controls. */
export default function ImageAction(
  props: ImageIntent & {
    class?: string;
    id?: string;
    ref?(element: HTMLElement): void;
    children: Element;
  },
) {
  const { control, report } = useImageAction(props);
  return (
    <ActionButton
      id={props.id}
      ref={props.ref}
      label={props.label}
      action={control}
      onFeedback={(outcome) => report(outcome.feedback)}
      class={props.class}
    >
      {props.children}
    </ActionButton>
  );
}
