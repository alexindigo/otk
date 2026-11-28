// SPDX-License-Identifier: LGPL-3.0-only
import "./SectionLabel.css" with { type: "text" };
import "./Tree.css" with { type: "text" };
import { createUniqueId, type Element, Show } from "solid-js";
import type { ProjectStatus } from "@otk/protocol";
import { ChevronDownIcon, ChevronIcon } from "./ChromeIcons.tsx";
import ActionButton from "./ActionButton.tsx";
import AutoMark from "./AutoMark.tsx";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
} from "../keyboard/context.tsx";

export const OTHER_PROGRAM = "Other";

/** A sidebar section separator. The caller supplies disclosure and rollup. */
export default function SectionLabel(props: {
  id?: string;
  label: string;
  description?: string;
  open: boolean;
  compact: boolean;
  controls: string;
  status: ProjectStatus;
  light?(): Element;
  auto?: boolean;
  control?: Element;
  editor?: Element;
  ref?(element: HTMLDivElement): void;
  onToggle(): Promise<void>;
}) {
  const ports = useCommandPorts();
  let requestedOpen = props.open;
  const command = {
    id: `program.disclose@${createUniqueId()}`,
    scope: "control" as const,
    category: "Controls",
    get title() {
      return `${props.open ? "Collapse" : "Expand"} ${
        props.description ?? props.label
      }`;
    },
    run: () => {
      requestedOpen = !props.open;
      return props.onToggle();
    },
  };
  ownedCommand(ports, command);
  const action = ports.commands.control(command.id, undefined, {
    target: {},
    shown: () => props.open === requestedOpen,
    unshown: "Program disclosure did not change.",
    recovery: "Open the program again.",
  });
  const hints = commandHints(ports);
  return (
    <div
      ref={props.ref}
      class={["otk-section-label", { "is-compact": props.compact }]}
      data-program={props.id}
      data-rollup={props.id && !props.open ? props.status : undefined}
      hidden={props.compact && props.open}
    >
      <Show
        when={props.editor}
        fallback={
          <>
            <ActionButton
              action={action}
              class="otk-section-toggle"
              expanded={props.open}
              controls={props.controls}
              label={props.description ?? props.label}
              title={hints.title(command.id, command.title)}
              onFeedback={() => {/* DisclosureFeedback owns save failure. */}}
            >
              <Show when={!props.compact}>
                <span class="otk-section-chevron" aria-hidden="true">
                  <Show when={props.open} fallback={<ChevronIcon />}>
                    <ChevronDownIcon />
                  </Show>
                </span>
                <span class="otk-section-name otk-control-label">
                  {props.label}
                </span>
                <AutoMark
                  active={!!props.auto}
                  label="Grouped by GitHub owner"
                />
              </Show>
              <Show when={!props.open}>
                {props.light?.()}
              </Show>
            </ActionButton>
            <Show when={props.control}>
              <span class="otk-section-control" data-no-reorder>
                {props.control}
              </span>
            </Show>
          </>
        }
      >
        <span class="otk-section-edit-icon" aria-hidden="true">
          <ChevronDownIcon />
        </span>
        <div class="otk-section-edit">{props.editor}</div>
      </Show>
    </div>
  );
}
