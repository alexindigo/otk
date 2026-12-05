// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal } from "solid-js";
import { retainForReload } from "../state/reload.tsx";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import Form, { type FormControl, FormInput } from "../components/Form.tsx";
import { taskNameDirty } from "./task-name-dirty.ts";

const taskNameField = "taskName";

export interface TaskNameInput {
  key?: string;
  name?: string;
  save(name: string): Promise<void>;
}
export function registerTaskDialogs(dialogs: DialogRegistry): void {
  dialogs.register<TaskNameInput>({
    id: "task-name",
    size: "form",
    commandId: "task.name",
    title: (input) => input.name === undefined ? "New task" : "Rename task",
    component: TaskName,
  });
}
function TaskName(props: DialogProps) {
  const input = props.input as TaskNameInput;
  const initialName = input.name ?? "";
  const [name, setName] = createSignal(initialName);
  let form: FormControl | undefined;
  props.guard({
    dirty: () =>
      taskNameDirty(
        name(),
        initialName,
        form?.pendingFieldValue(taskNameField),
      ),
  });
  if (input.key) {
    retainForReload(`task-name:${input.key}`, {
      snapshot: name,
      restore(value) {
        setName(String(value));
      },
    });
  }
  return (
    <Form
      title="Task name"
      submitLabel="Save task"
      tooltip="Task name - create the task or save the renamed task."
      pendingLabel={input.name === undefined
        ? "Creating task..."
        : "Renaming task..."}
      control={(control) => form = control}
      onSubmit={async (data) => {
        await input.save(String(data.get(taskNameField)).trim());
        props.close();
      }}
    >
      <label>
        Name<FormInput
          name={taskNameField}
          required
          value={name()}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </label>
    </Form>
  );
}
