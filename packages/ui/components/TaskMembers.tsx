// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, For, Show } from "solid-js";
import {
  type ActionControl,
  type ContextTarget,
  lamp,
  type TaskMember,
} from "@otk/client";
import type { SessionContextTarget } from "../features/session-context.ts";
import ActionButton from "./ActionButton.tsx";
import { ChevronDownIcon } from "./ChromeIcons.tsx";
import CompactCrumbTitle from "./CompactCrumbTitle.tsx";
import { contextTarget } from "./context-target.ts";
import { nativeAttributes } from "./native-attributes.ts";
import OverflowRow from "./OverflowRow.tsx";
import { location } from "./selection.ts";
import StatusLight from "./StatusLight.tsx";
import Menu from "./surface/Menu.tsx";
import type { PopoverControl } from "./surface/Popover.tsx";
import { TitleLabel } from "./TitleEditor.tsx";
import "./TaskMembers.css" with { type: "text" };
import { ExecutionLed } from "./ConnectionLight.tsx";

type Member = TaskMember & { key: string };
export default function TaskMembers(props: {
  members: readonly TaskMember[];
  selected?: string;
  task: string;
  openAction(member: TaskMember): ActionControl;
  target(id: string): ContextTarget<SessionContextTarget>;
  current(): Element;
  /** Reserve room for the nested fit only when there is real ancestry. */
  nested?: boolean;
}): Element {
  const items = () => props.members.map((row) => ({ ...row, key: row.id }));
  const status = (row: TaskMember) =>
    row.waiting
      ? (
        <ExecutionLed
          state={row.waiting.phase === "failed"
            ? "error"
            : row.waiting.phase === "ready"
            ? "connected"
            : "connecting"}
        />
      )
      : (
        <StatusLight
          small
          state={lamp(row.lamp)}
          dependencies={row.dependencies}
        />
      );
  const label = (
    row: () => TaskMember,
    compact: () => boolean,
    measure = false,
  ) => (
    <span class="otk-task-member-label">
      {status(row())}
      <span class="otk-control-label otk-task-member-title">
        <TitleLabel>
          <Show when={compact()} fallback={row().title}>
            <CompactCrumbTitle title={row().title} measure={measure} />
          </Show>
        </TitleLabel>
      </span>
    </span>
  );
  const measure = (row: Member, compact: boolean) => {
    if (row.id !== props.selected) {
      return (
        <span class="otk-task-member-control">
          {label(() => row, () => compact, true)}
        </span>
      );
    }
    return (
      <span class="otk-task-member-control otk-task-member-current-measure">
        <span class="otk-task-member-label">
          {status(row)}
          <span class={compact ? "otk-task-member-title-floor" : undefined}>
            {row.title}
          </span>
        </span>
      </span>
    );
  };
  const folded = (keys: () => readonly string[]) => {
    let menu: PopoverControl | undefined;
    const rows = () => props.members.filter(({ id }) => keys().includes(id));
    return (
      <div role="listitem">
        <Menu
          label={`More sessions in ${props.task}`}
          title={`More sessions in ${props.task}`}
          size="fit"
          triggerLabel={`${keys().length} more`}
          tooltip="More sessions in this task - idle sessions that didn't fit."
          triggerClass="otk-task-member-control otk-task-member-more"
          trigger={
            <span class="otk-task-member-label">
              <span>{keys().length} more</span>
              <ChevronDownIcon />
            </span>
          }
          control={(value) => menu = value}
          dismissOnAction={false}
        >
          <For each={rows()} keyed={(row) => row.id}>
            {(row) => (
              <ActionButton
                class="otk-task-member-menu-row"
                action={props.openAction(row())}
                label={row().title}
                onShown={() => menu?.close()}
              >
                {label(row, () => false)}
              </ActionButton>
            )}
          </For>
        </Menu>
      </div>
    );
  };
  return (
    <Show
      when={props.members.length >= 2 ||
        props.members.some((member) =>
          member.waiting || member.id !== props.selected
        )}
      fallback={props.current()}
    >
      <div
        class="otk-task-members"
        role="list"
        aria-label={`Sessions in ${props.task}`}
      >
        <OverflowRow<Member>
          singleLine
          items={items()}
          required={props.members.filter((row) =>
            row.required || row.id === props.selected
          ).map((row) => row.id)}
          grow={props.nested ? props.selected : undefined}
          fitItem={props.nested ? undefined : props.selected}
          reveal={props.selected}
          measure={(row) => measure(row, false)}
          compactMeasure={(row) => measure(row, true)}
          more={folded}
        >
          {(row, compact) => {
            const bindTarget = contextTarget(() => props.target(row().id));
            const place = nativeAttributes(() =>
              location({
                class: "otk-task-member",
                current: row().id === props.selected,
                value: "true",
              })
            );
            return (
              <div
                role="listitem"
                ref={place.ref}
                {...place.attributes}
                data-task-member={row().id}
                data-execution-waiting={row().waiting?.phase}
              >
                <Show
                  when={row().id === props.selected}
                  fallback={
                    <ActionButton
                      class="otk-task-member-control"
                      action={props.openAction(row())}
                      label={row().title}
                      attributes={{
                        "data-crumb": row().id,
                      }}
                      tooltip={`Session ${row().title} - switch to this session in this task.`}
                      ref={(element) => {
                        if (!row().waiting) bindTarget(element);
                      }}
                    >
                      {label(row, compact)}
                    </ActionButton>
                  }
                >
                  <Show when={row().waiting} fallback={props.current()}>
                    <span class="otk-task-member-control">
                      {label(row, compact)}
                    </span>
                  </Show>
                </Show>
              </div>
            );
          }}
        </OverflowRow>
      </div>
    </Show>
  );
}
