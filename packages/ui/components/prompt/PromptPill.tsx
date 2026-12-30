// SPDX-License-Identifier: LGPL-3.0-only
import "./PromptPill.css" with { type: "text" };
import { Show } from "solid-js";
import { ownedAction, useCommandPorts } from "../../keyboard/context.tsx";
import ActionButton from "../ActionButton.tsx";
import {
  ClipboardIcon,
  CloseIcon,
  FileIcon,
  ImagesIcon,
  PersonIcon,
} from "../ChromeIcons.tsx";
import { tooltip } from "../tooltip.ts";
import { inlineImageChip } from "@otk/client";
import { type Chip, draftImageSource } from "./model.ts";
import { forwardPillClick } from "./pill-click.ts";

export function chipFeedbackID(chip: Chip) {
  return `otk-prompt-chip-feedback-${chip.id}`;
}

export type PromptPillActions = {
  onOpen(chip: Chip): void | Promise<void>;
  onRemove(chip: Chip): void;
};

export default function PromptPill(
  props: PromptPillActions & {
    chip: Chip;
    focusable?: boolean;
  },
) {
  const options = {
    arguments: { type: "object", properties: { id: { type: "string" } } },
  } as const;
  const part = () => props.chip.part;
  const name = () => {
    const value = part();
    return value.kind === "file" && value.source !== "path"
      ? value.name
      : props.chip.label;
  };
  const open = ownedAction(
    "chip.open",
    () => props.onOpen(props.chip),
    { ...options, description: `Attachment ${props.chip.label} - ${name()}` },
  );
  const remove = ownedAction(
    "chip.remove",
    () => props.onRemove(props.chip),
    { ...options, description: `Remove ${props.chip.label} from the draft.` },
  );
  const { commands } = useCommandPorts();
  const action = (id: string) =>
    commands.control(id, { id: props.chip.id }, {
      target: { label: props.chip.label },
      shown: () => true,
      unshown: "The draft did not change.",
      recovery: "Try the attachment action again.",
    });
  const thumbnail = () => draftImageSource(part())?.url;
  let openControl: HTMLElement | undefined;
  const tabindex = () => props.focusable ? 0 : -1;
  return (
    <span
      class={["otk-prompt-pill", {
        "is-tray-pill": !!props.focusable,
        "has-error": !!(props.chip.error || props.chip.validation),
      }]}
      aria-busy={props.chip.pending ? "true" : "false"}
      contenteditable="false"
      data-chip-id={props.chip.id}
      {...tooltip(name())}
      onPointerDown={(event) => {
        if (!props.focusable && event.button === 0) event.preventDefault();
      }}
      onClick={(event) =>
        forwardPillClick(
          event.target instanceof Element ? event.target : undefined,
          openControl,
          !!thumbnail(),
        )}
    >
      <span
        class="otk-prompt-pill-slot otk-prompt-pill-lead"
        aria-hidden="true"
      >
        <Show
          when={!inlineImageChip(props.chip) && thumbnail()}
          fallback={part().kind === "text"
            ? <ClipboardIcon />
            : part().kind === "agent"
            ? <PersonIcon />
            : inlineImageChip(props.chip)
            ? <ImagesIcon />
            : <FileIcon />}
        >
          {(source) => <img src={source()} alt="" />}
        </Show>
      </span>
      <ActionButton
        ref={(node) => openControl = node}
        action={action(open.commandId)}
        class="otk-prompt-pill-label otk-control-label"
        tabindex={tabindex()}
        descriptionID={props.chip.validation
          ? chipFeedbackID(props.chip)
          : undefined}
      >
        {props.chip.label}
        {props.chip.pending ? " reading..." : ""}
      </ActionButton>
      <ActionButton
        action={action(remove.commandId)}
        class="otk-prompt-pill-slot otk-prompt-pill-remove"
        tabindex={tabindex()}
        label={`Remove ${props.chip.label}`}
      >
        <CloseIcon />
      </ActionButton>
    </span>
  );
}
