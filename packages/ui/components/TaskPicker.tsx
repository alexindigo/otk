// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import {
  type ActionControl,
  type InboxTab,
  lamp,
  lampRunning,
} from "@otk/client";
import MenuItem from "./surface/MenuItem.tsx";
import ListPicker, { type ListPickerControl } from "./ListPicker.tsx";
import StatusLight from "./StatusLight.tsx";
import { PlusIcon } from "./ChromeIcons.tsx";
import "./ProgramPicker.css" with { type: "text" };

export const ADD_TO_TASK = "Add to task";
export const MOVE_TO_TASK = "Move to task...";

export function AddToTaskIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-width="1.4"
    >
      <path d="M2 4h8M2 7h6M2 10h4M8 11h6m-3-3v6" />
    </svg>
  );
}

export type TaskPick = { kind: "task"; id: string } | { kind: "discovered" } | {
  kind: "new";
};

/** Uses the same anchored ListPicker and fixed footer as Move to program. */
export default function TaskPicker(props: {
  project: string;
  tasks: readonly Extract<InboxTab, { kind: "task" }>[];
  discovered?: Extract<InboxTab, { kind: "discovered" }>;
  sourceTask?: string;
  control(control: ListPickerControl): void;
  onClose(): void;
  onPick(choice: TaskPick): void;
}) {
  let picker: ListPickerControl;
  const pick = (choice: TaskPick) => {
    // Close clears the captured invocation, so deliver the choice first.
    props.onPick(choice);
    picker.close();
  };
  const choiceAction = (choice: TaskPick): ActionControl => ({
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run() {
      pick(choice);
      return Promise.resolve({ kind: "shown" });
    },
  });
  return (
    <ListPicker<TaskPick>
      class="otk-program-picker otk-task-picker"
      label={props.sourceTask ? MOVE_TO_TASK : ADD_TO_TASK}
      search="Find a task"
      compact
      candidateMark
      groups={[{
        key: "tasks",
        label: `Tasks in ${props.project}`,
        items: props.tasks.flatMap((tab) =>
          tab.id !== props.sourceTask
            ? [{
              key: tab.id,
              value: { kind: "task", id: tab.id },
              label: tab.title,
              leading: (
                <span aria-hidden="true">
                  <StatusLight
                    small
                    state={lamp(tab.lamp)}
                    running={lampRunning(tab.lamp)}
                    dependencies={tab.dependencies}
                    unsentDrafts={tab.unsentDrafts}
                  />
                </span>
              ),
            }]
            : []
        ),
      }]}
      control={(value) => {
        picker = value;
        props.control(value);
      }}
      onClose={props.onClose}
      onPick={props.onPick}
      footer={
        <div class="otk-program-picker-footer">
          <Show when={props.sourceTask}>
            <MenuItem
              kind="action"
              label="Discovered"
              tooltip="Discovered - move this session out of its task."
              action={choiceAction({ kind: "discovered" })}
              statusIndicator={
                <span aria-hidden="true">
                  <StatusLight
                    small
                    state={lamp(props.discovered?.lamp)}
                    running={lampRunning(props.discovered?.lamp)}
                    dependencies={props.discovered?.dependencies}
                    unsentDrafts={props.discovered?.unsentDrafts}
                  />
                </span>
              }
            />
          </Show>
          <MenuItem
            kind="action"
            label="New task..."
            tooltip="New task - create a task for this session."
            action={choiceAction({ kind: "new" })}
            icon={PlusIcon}
          />
        </div>
      }
    />
  );
}
